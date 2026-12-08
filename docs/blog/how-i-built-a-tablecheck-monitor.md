---
layout: default
kind: post
title: "How I Built a TableCheck Monitor and Finally Got a Seat at a Booked-Out Restaurant"
description: "A practical TableCheck monitor that polls availability, sends Discord alerts, survives rate limits, and optionally checks out with GMO tokenization and 3-D Secure."
tags: tablecheck, node, discord, showdev
cover_image: https://raw.githubusercontent.com/rtunazzz/seatgoblin/main/assets/social.png
permalink: /blog/how-i-built-a-tablecheck-monitor/
canonical_url: https://rtunazzz.github.io/seatgoblin/blog/how-i-built-a-tablecheck-monitor/
---

The page was gray for days. I kept refreshing it anyway, more than I’d like to admit, hoping a cancellation would appear. It was one seat at a small Shibuya restaurant that had been booked solid. Every refresh ended the same way.

So I stopped refreshing and built a [**TableCheck monitor**](https://github.com/rtunazzz/seatgoblin): a small Node process that watches the same availability data the booking page uses and pings Discord when something opens.

It worked. Discord buzzed, I opened the link, and the seat was mine. The tool did not book it for me — the alert did its job, and I did the rest. That distinction matters, and it is also where the interesting engineering lives.

## Why not just refresh the page?

TableCheck's booking page is a JavaScript app, but the timetable underneath is just JSON:

```text
GET /<locale>/shops/<shop>/available/timetable
    ?reservation[start_date]=YYYY-MM-DD
    &reservation[num_people_adult]=1
```

No browser, no account, no API key. You need the shop slug, a date, a party size, and something to notify you.

The response is a map of dates to slots:

```json
{
  "data": {
    "slots": {
      "2026-12-08": {
        "1796695200": { "available": true, "seconds": 39600, "meal": "lunch" }
      }
    }
  }
}
```

Two details matter:

1. **Party size is required.** Without `num_people_adult`, the endpoint answers `{"status":"disabled"}`.
2. **The window can move.** Some shops return a rolling seven-day window. If you assume your date is in the response, a shifted window can hide the slot. The watcher asks for each target date separately.

`available: true` is bookable. `rr_available` is request-only and is ignored.

## The first version

The first version was deliberately small. It polled every two minutes, filtered by date and time window, and posted new slots to a Discord webhook. `state.json` stopped it from re-pinging the same slot after a restart.

The boring parts are what made it reliable:

- 120 seconds normally; 60 seconds around 08:55–09:15 local, when many shops release seats.
- Jitter, so requests do not line up perfectly.
- Backoff on errors and 429s, honoring `Retry-After`.
- A stop timestamp, so it does not run forever.

The config is a JSON file. One shop looks like this:

```json
{
  "timezone": "Asia/Tokyo",
  "partySize": 1,
  "shops": [
    {
      "shop": "your-shop-slug",
      "targets": [
        { "date": "2026-12-08" },
        { "date": "2026-12-09", "after": "17:00" }
      ]
    }
  ]
}
```

Multiple shops are just more entries. Each can have its own party size, timezone, locale, and date targets.

## The ping

I was doing something else when Discord buzzed. One slot, on a date that had been unavailable for days. I opened the link, picked the time, and booked it.

That was the payoff: not a bot that books for me, but a monitor that tells me the second the page changes. The seat was real. The refresh race was over.

## Then I went down the checkout rabbit hole

Once the watcher worked, the obvious question was: can it book too?

The first surprise: the review page is **session-bound**. The URL with the ~5-minute hold only works in the browser session that created it. Send it to your phone and you land back on the reserve page. A Discord link cannot finish the payment.

The second surprise: the payment gateway. TableCheck's common storefront uses GMO Payment Gateway (mul-pay). The card fields are not posted directly. The page loads `static.mul-pay.jp/ext/js/token.js`, which:

1. builds `cardno|expire|securitycode|holdername|tokennumber`;
2. encrypts it with AES-128-CBC and a PBKDF2-derived key;
3. RSA-encrypts the key material with a public key embedded in the SDK;
4. seals the request with SHA-1.

No private key. No HMAC secret. I reimplemented it in about 80 lines of Node with `crypto`, checked the seal against a captured live request, and moved the checkout to HTTP. The implementation is in [`src/gmo.mjs`](https://github.com/rtunazzz/seatgoblin/blob/main/src/gmo.mjs):

```text
reserve page → menu_items → reserve/create → review
→ payment_gateways_v2 → GMO token → PUT /reserve/review
```

The mock-card test was the useful one. A test PAN tokenizes (`resultCode: "000"`), then TableCheck answers `303` back to review with “Failed to create Payment.” No booking, no charge. That is exactly what a test should do.

## 3-D Secure is the wall

The flow is built to finish over HTTP when the card skips 3DS. If the issuer challenges, the gateway redirects outside `tablecheck.com`. The checkout opens a visible Playwright window with the same cookies and waits for a human.

That is the honest limit: **unattended 3-D Secure does not work** unless the card skips the challenge. The monitor is still useful without checkout. The auto-book path is opt-in and best-effort. The full flow and caveats are in [docs/auto-checkout.md](https://github.com/rtunazzz/seatgoblin/blob/main/docs/auto-checkout.md).

## What I actually use

The notify-only path got the seat. I left checkout off for the run that mattered. The auto-book path is there for a release window, with a browser fallback and a clear failure mode.

If you are refreshing a TableCheck page by hand, the install is small:

```bash
git clone https://github.com/rtunazzz/seatgoblin.git
cd seatgoblin
cp config.example.json config.json
# edit shop slugs, dates, party size, time windows

export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
node src/watch.mjs --config config.json
```

No npm install for watching. It runs on Node built-ins. Playwright is only needed when a card triggers 3-D Secure.

## What I would do differently

- **Start notify-only.** It is the part that reliably works and the part that got the seat.
- **Respect the release window.** Burst polling around the daily drop beats hammering the endpoint all day.
- **Do not fight 3DS.** If the card challenges, a human has to finish it. Plan for that.
- **Keep a dedupe file.** The last thing you want is a restart that re-pings every slot you have already seen.

## FAQ

**Is this a TableCheck bot?**
It is a TableCheck monitor and bot: it watches availability, sends Discord alerts, and can optionally create a hold and pay.

**Can it snipe a TableCheck reservation?**
It can poll fast around a release window and attempt the hold and payment. If the card requires 3-D Secure, you will need to finish the challenge in the browser.

**Does it work for any TableCheck restaurant?**
It supports the common storefront. Shops on a different availability or checkout API need an adapter.

**Do I need a TableCheck account?**
No for watching. Auto-checkout needs customer details and a card.

**Is it polite?**
The defaults are deliberately slow: 120 seconds normally, 60 seconds in the release burst, with jitter and backoff. Tune it down only if you know the shop tolerates it.

---

The code, config example, and checkout notes are in **[SeatGoblin on GitHub](https://github.com/rtunazzz/seatgoblin)**. If it saves you a refresh loop, a star helps other people find it.