---
layout: default
title: "TableCheck Monitor, Bot & Sniper"
description: "A TableCheck monitor, bot, and sniper for open seats. Discord alerts, multi-shop watching, date/time windows, burst polling, dedupe, and optional 3-D Secure checkout."
permalink: /
---

<div class="hero">
  <img class="hero-logo" src="{{ site.baseurl }}/assets/icon.svg" alt="SeatGoblin">
  <h1>SeatGoblin</h1>
  <p class="tagline">A TableCheck monitor, bot, and sniper for open seats. Get a Discord alert the moment a reservation appears — and optionally check out with 3-D Secure.</p>
  <div class="buttons">
    <a class="button" href="https://github.com/rtunazzz/seatgoblin">View on GitHub</a>
    <a class="button secondary" href="{{ site.baseurl }}/blog/how-i-built-a-tablecheck-monitor/">Read the story</a>
  </div>
</div>

## What it does

- Watches one or many TableCheck shops for open seats.
- Filters by date, time window, and party size.
- Polls harder around the daily release window.
- Sends Discord embeds with a booking link.
- Deduplicates slots so restarts do not re-ping.
- Optionally creates the hold and checks out with a card.

## How it works

SeatGoblin reads the same public timetable JSON the TableCheck booking page uses. No login, API key, or browser is needed to watch availability.

```text
GET /<locale>/shops/<shop>/available/timetable
    ?reservation[start_date]=YYYY-MM-DD
    &reservation[num_people_adult]=2
```

The watcher runs on Node built-ins. It polls every 120 seconds normally, every 60 seconds around 08:55–09:15 in the configured timezone, and backs off on errors and 429s. `state.json` keeps a restart from re-notifying slots you have already seen.

## Optional checkout

Checkout is HTTP first: it creates the hold, reads the review form, tokenizes the card with the GMO/mul-pay flow, and submits the payment. If the issuer asks for 3-D Secure, it opens a visible browser with the same session cookies and waits for a human.

The review page is session-bound, so a Discord link alone cannot finish payment. The notify-only path is the reliable default; auto-checkout is opt-in.

## Get started

```bash
git clone https://github.com/rtunazzz/seatgoblin.git
cd seatgoblin
cp config.example.json config.json

export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
node src/watch.mjs --config config.json
```

One check without notifying:

```bash
node src/watch.mjs --config config.json --once --dry-run
```

## Blog

- [How I Built a TableCheck Monitor and Finally Got a Seat at a Booked-Out Restaurant]({{ site.baseurl }}/blog/how-i-built-a-tablecheck-monitor/)

## Reference

- [TableCheck availability API]({{ site.baseurl }}/tablecheck-availability-api/) — the timetable endpoint, parameters, response shape, and rate limits.
- [TableCheck cancellations]({{ site.baseurl }}/tablecheck-cancellations/) — how a booked-out slot reopens, and how to catch it.
- [Auto-checkout notes]({{ site.baseurl }}/auto-checkout/) — the GMO tokenizer flow and the 3-D Secure wall.

## FAQ

**Is SeatGoblin a TableCheck bot?**
It is a TableCheck monitor and bot: it watches availability, sends Discord alerts, and can optionally create a hold and pay.

**Can it snipe a TableCheck reservation?**
It can poll fast around a release window and attempt the hold and payment. If the card requires 3-D Secure, a human has to finish the challenge.

**Does it work for any TableCheck restaurant?**
It supports the common TableCheck storefront. Shops on a different availability or checkout API need an adapter.

**Do I need a TableCheck account?**
No for watching. Auto-checkout needs customer details and a card.