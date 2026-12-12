---
layout: default
title: "Restaurant Availability Monitor, Bot & Sniper"
description: "A restaurant availability monitor, bot, and sniper for open seats on TableCheck, Tabelog, Pocket Concierge, Hot Pepper, Resy, Dish Cult, and RestaurantWeek, plus Nesnězeno discounted offers. Discord alerts, multi-shop watching, date/time windows, burst polling, and optional checkout."
permalink: /
---

<div class="hero">
  <img class="hero-logo" src="{{ site.baseurl }}/assets/icon.svg" alt="SeatGoblin">
  <h1>SeatGoblin</h1>
  <p class="tagline">A restaurant availability monitor, bot, and sniper for open seats. Get a Discord alert the moment a reservation appears — and optionally check out.</p>
  <div class="buttons">
    <a class="button" href="https://github.com/rtunazzz/seatgoblin">View on GitHub</a>
    <a class="button secondary" href="{{ site.baseurl }}/blog/how-i-built-a-tablecheck-monitor/">Read the story</a>
  </div>
</div>

## What it does

- Watches reservation inventory on TableCheck, Tabelog, Pocket Concierge, Hot Pepper, Resy, Dish Cult, or RestaurantWeek.
- Watches Nesnězeno discounted offers without confusing them with table availability.
- Filters by date (exact, a range, or a rolling window), time window, and party size.
- Polls harder around the daily release window.
- Sends Discord embeds with a booking link.
- Deduplicates slots so restarts do not re-ping, and alerts once when a slot that was gone comes back.
- Optionally books and checks out with a card (TableCheck, Pocket Concierge, Resy).

## How it works

SeatGoblin reads the same public availability the provider's booking page uses. Watching needs no login, API key, or browser; a provider page explains the endpoint and the quirks per platform:

- [TableCheck]({{ site.baseurl }}/providers/tablecheck/) — the public timetable JSON, no login.
- [Tabelog]({{ site.baseurl }}/providers/tabelog/) — the English booking calendar, ~82 days.
- [Pocket Concierge]({{ site.baseurl }}/providers/pocketconcierge/) — one GraphQL query per venue and date.
- [Hot Pepper]({{ site.baseurl }}/providers/hotpepper/) — a seat check per course, time, and party.
- [Resy]({{ site.baseurl }}/providers/resy/) — `/4/find` with a public client key.
- [Dish Cult]({{ site.baseurl }}/providers/dishcult-research/) — ResDiary's widget API, one request per date.
- [RestaurantWeek]({{ site.baseurl }}/providers/restaurantweek-research/) — the festival's GraphQL catalog and slot grid, while a sale is on.
- [Nesnězeno]({{ site.baseurl }}/providers/nesnezeno-research/) — live discounted offers and restocks.

The watcher runs on Bun with no dependencies. It polls on a schedule you configure, bursts harder around the daily release window, and backs off on errors and 429s. `state.json` keeps a restart from re-notifying slots you have already seen.

## Optional checkout

Checkout is HTTP first: it creates the hold or details a slot, then confirms with the card or session the provider requires. TableCheck's 3-D Secure challenge is the one step that opens a visible browser and waits for a human. Everything stays off unless you enable it.

The notify-only path is the reliable default; auto-checkout is opt-in. Read [Auto-checkout notes]({{ site.baseurl }}/auto-checkout/) first.

## Get started

Clone the repo and follow the [README](https://github.com/rtunazzz/seatgoblin#readme) for the config reference and CLI. Its [example workflows](https://github.com/rtunazzz/seatgoblin#example-workflows) cover fixed-date cancellations, release windows, rolling searches, optional checkout, and discounted offers.

```bash
git clone https://github.com/rtunazzz/seatgoblin.git
cd seatgoblin
cp config.example.json config.json
export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
bun src/watch.mjs
```

## Blog

- [Set Up a Restaurant Availability Bot Without Writing Code]({{ site.baseurl }}/blog/set-up-a-restaurant-availability-bot/) — no programming needed.
- [When Booked-Out Tables Reappear]({{ site.baseurl }}/blog/when-booked-out-tables-reappear/) — release windows and cancellation cutoffs.
- [How I Built a TableCheck Monitor and Finally Got a Seat at a Booked-Out Restaurant]({{ site.baseurl }}/blog/how-i-built-a-tablecheck-monitor/)

## Reference

- [Providers]({{ site.baseurl }}/providers/) — endpoint and behaviour notes per platform.
- [TableCheck availability API]({{ site.baseurl }}/tablecheck-availability-api/) — the timetable endpoint, parameters, response shape, and rate limits.
- [TableCheck cancellations]({{ site.baseurl }}/tablecheck-cancellations/) — how a booked-out slot reopens, and how to catch it.
- [Auto-checkout notes]({{ site.baseurl }}/auto-checkout/) — holds, tokenization, and the 3-D Secure wall.

## FAQ

**Is SeatGoblin a TableCheck bot?**
It works as a TableCheck monitor and bot — it watches availability, sends Discord alerts, and can optionally create a hold and pay — and it also watches Tabelog, Pocket Concierge, Hot Pepper, Resy, Dish Cult, and RestaurantWeek, plus Nesnězeno discounted offers.

**Can it snipe a TableCheck reservation?**
It can poll fast around a release window and attempt the hold and payment. If the card requires 3-D Secure, a human has to finish the challenge.

**Does it work for any TableCheck restaurant?**
It supports the common TableCheck storefront. Shops on a different availability or checkout API need an adapter.

**Do I need a TableCheck account?**
No for watching. Auto-checkout takes customer details and a card for TableCheck, and a saved provider session for Pocket Concierge or Resy.