---
title: "How I Built a TableCheck Monitor and Finally Got a Seat at a Booked-Out Restaurant"
published: false
description: "A practical TableCheck monitor that polls availability, sends Discord alerts, survives rate limits, and optionally checks out with GMO tokenization and 3-D Secure."
tags: tablecheck, node, discord, showdev
cover_image: https://raw.githubusercontent.com/rtunazzz/seatgoblin/main/assets/social.png
# canonical_url: https://your-blog.example/how-i-built-a-tablecheck-monitor
---

> Draft. Publish on your blog or dev.to, then set `published: true` and add the canonical URL.

For days, every refresh ended the same way: the date was grayed out, the time slots were gone, and the page offered a waitlist I did not want. I was trying to get one seat at a small Shibuya restaurant that was booked solid. So I built a [**TableCheck monitor**](https://github.com/rtunazzz/seatgoblin): a small Node process that watches the same availability data the booking page uses and pings Discord the moment something opens.

It worked. A slot appeared, Discord lit up, and I opened the link and booked the seat. This is the story of the tool, the parts that were harder than expected, and the auto-checkout rabbit hole I went down afterwards.

## Why build a TableCheck monitor?

TableCheck's booking page is a JavaScript app. Underneath it, the page asks a JSON endpoint for the timetable. That means you do not need a browser, a login, or an API key to watch availability. You need the shop slug, a date, a party size, and something to notify you.

I wanted a few things the page's own notify flow did not give me:

- exact dates and time windows, not just "any availability";
- several shops and dates in one process;
- a Discord channel I already watch;
- a burst mode around the daily release window, when the good slots actually appear.

## The endpoint

The core request looks like this:

```text
GET /<locale>/shops/<shop>/available/timetable
    ?reservation[start_date]=YYYY-MM-DD
    &reservation[num_people_adult]=2
```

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
2. **The window can move.** Some shops return a rolling seven-day window. If you only request one start date and assume the response contains your date, a shifted window can hide the slot you care about. The watcher requests each target date separately.

`available: true` is bookable. `rr_available` is request-only and is ignored.

## Discord alerts, burst polling, and dedupe

The watcher is deliberately boring:

- Poll every 120 seconds during the day.
- Poll every 60 seconds around 08:55–09:15 local, when many shops release seats.
- Add jitter so the requests do not line up perfectly.
- Back off exponentially on errors, honoring `Retry-After` on 429s.
- Store notified slots in `state.json` so a restart does not re-ping.
- Stop at a configured timestamp instead of running forever.

The config is a JSON file. A single shop looks like this:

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

Multiple shops are just more entries in `shops`, each with its own party size, timezone, locale, and date targets.

The notifier posts Discord embeds with the shop, date, time, party size, and a booking link. Lifecycle messages cover startup, fatal errors, and the stop time.

## The ping

The alert arrived while I was doing something else. One slot, on a date that had been unavailable for days. I opened the booking link, picked the time, and booked it.

That was the whole payoff: not a bot that books for me, but a monitor that tells me the second the page changes. The seat was real; the refresh race was over.

## The auto-checkout rabbit hole

Once the watcher worked, the obvious question was: can it book too?

The first surprise is that the review page is **session-bound**. The URL that shows your ~5-minute hold is tied to the browser session that created it. Sending that URL to your phone redirects to the reserve page. A plain Discord link cannot finish the payment.

The second surprise is the payment gateway. TableCheck's common storefront uses GMO Payment Gateway (mul-pay). The card fields are not posted directly. The page loads `static.mul-pay.jp/ext/js/token.js`, which:

1. builds `cardno|expire|securitycode|holdername|tokennumber`;
2. encrypts it with AES-128-CBC and a PBKDF2-derived key;
3. RSA-encrypts the key material with a public key embedded in the SDK;
4. seals the request with SHA-1.

There is no private key or HMAC secret to obtain. I reimplemented the flow in about 80 lines of Node using `crypto`, verified the seal against a captured live request, and moved the checkout to HTTP. The implementation is in [`src/gmo.mjs`](https://github.com/rtunazzz/seatgoblin/blob/main/src/gmo.mjs):

```text
reserve page → menu_items → reserve/create → review
→ payment_gateways_v2 → GMO token → PUT /reserve/review
```

The mock-card test was the useful one. A test PAN tokenizes successfully (`resultCode: "000"`), then TableCheck answers `303` back to the review page with “Failed to create Payment.” No booking, no charge. That is exactly what you want from a test.

## 3-D Secure is the real wall

A non-3DS card can complete over HTTP. If the issuer challenges, the gateway redirects outside `tablecheck.com`. At that point the checkout opens a visible Playwright window with the same session cookies and waits for a human to finish the challenge.

That is the honest limitation: **unattended 3-D Secure does not work** unless your card skips the challenge. The monitor is still fully useful without checkout; the auto-book path is opt-in and best-effort. The full flow and caveats are in [docs/auto-checkout.md](https://github.com/rtunazzz/seatgoblin/blob/main/docs/auto-checkout.md).

## The result

The notify-only path got the seat. The checkout path is there for the next release window, with the browser fallback for 3DS and a clear failure mode when the gateway says no.

If you are refreshing a TableCheck page by hand, the tool is deliberately small:

```bash
git clone https://github.com/rtunazzz/seatgoblin.git
cd seatgoblin
cp config.example.json config.json
# edit shop slugs, dates, party size, time windows

export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
node src/watch.mjs --config config.json
```

There is no npm install for watching. It runs on Node built-ins. Playwright is only needed when a card triggers 3-D Secure.

## What I would do differently

- **Start notify-only.** It is the part that reliably works and the part that got the seat.
- **Respect the release window.** Burst polling around the daily drop is more effective than hammering the endpoint all day.
- **Do not fight 3DS.** If the card challenges, a human has to finish it. Plan for that instead of pretending it will not happen.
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