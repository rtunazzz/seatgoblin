---
layout: default
kind: post
title: "Set Up a Restaurant Availability Bot Without Writing Code"
description: "A walkthrough for non-programmers: one config file, a Discord webhook, and a watcher that pings you the moment a table opens on TableCheck, Tabelog, Pocket Concierge, Hot Pepper, or Resy."
permalink: /blog/set-up-a-restaurant-availability-bot/
---

You do not need to program to run this. You need Node.js, a Discord server you can post to, and about ten minutes. Everything else is one JSON file with a restaurant URL in it.

This is the setup for [SeatGoblin](https://github.com/rtunazzz/seatgoblin), a watcher that checks restaurant availability on a schedule and pings Discord when a seat opens — on TableCheck, Tabelog, Pocket Concierge, Hot Pepper, or Resy.

## What you need

- **Node.js 18 or newer.** On macOS `brew install node`; on Ubuntu `sudo apt install nodejs npm`; on Windows the installer from nodejs.org. The watcher itself has no dependencies, so there is no `npm install`.
- **A Discord webhook.** Server settings → Integrations → Webhooks → New Webhook, pick the channel, copy the URL. Treat it like a password: anyone with it can post there.

## Get the code

```bash
git clone https://github.com/rtunazzz/seatgoblin.git
cd seatgoblin
cp config.example.json config.json
```

## Describe what you want to watch

Open `config.json`. The minimum is a shop and a date:

```json
{
  "shops": [
    {
      "shop": "https://www.tablecheck.com/en/shops/your-shop/reserve",
      "targets": [{ "date": "2026-12-20", "after": "18:00" }]
    }
  ]
}
```

Paste the URL of the restaurant page you keep refreshing. SeatGoblin works out the platform from the domain — TableCheck, Tabelog, Pocket Concierge, Hot Pepper, Resy — so `provider` is optional.

Three things worth setting while you are here:

- **`partySize`** — a single number, `[1, 2]` if you would take either, or `{"min": 1, "max": 3}`. Each size is checked separately, and a table that fits both becomes one alert.
- **`after` / `before`** — the window you can actually make. A slot at 17:30 is noise if you finish work at 18:30.
- **`poll.seconds`** — 120 by default. Lower is not automatically better; Tabelog, for one, requires 120 or more.

## Start it

```bash
export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
node src/watch.mjs --config config.json
```

On Windows PowerShell, `$env:DISCORD_WEBHOOK_URL='...'` instead of `export`.

You should see a "Watcher started" message in the channel within a few seconds. That is the startup check — if it does not arrive, the webhook is wrong, not the shop.

To test without notifying:

```bash
node src/watch.mjs --config config.json --once --dry-run
```

That prints the slots it would have alerted on.

## Keep it running

The watcher is only useful if it is up at the moment a table is released. `nohup` works, but a crash or a reboot leaves you with silence — and silence looks exactly like "nothing opened". The repo ships a systemd unit:

```bash
mkdir -p ~/.config/systemd/user
cp deploy/seatgoblin.service ~/.config/systemd/user/
# edit WorkingDirectory to where you cloned it
systemctl --user enable --now seatgoblin
```

The service restarts on crash and reads `.env` from the repo for the webhook.

## When it does not ping

Three things, in order of likelihood:

1. **The webhook is not set** in the shell that started it, or the service is not reading `.env`.
2. **The date is outside the platform's window.** Tabelog publishes roughly 82 days ahead; a date beyond that is not "sold out", it does not exist yet.
3. **Your filters are too tight.** `filter.meal`, `filter.maxPrice`, or a narrow `after`/`before` can quietly exclude everything. A filter a platform cannot evaluate fails at startup instead of silently doing nothing — read the error.

## What you get

One embed per new slot: the restaurant photo, the date with a relative "in 3 days", the time, the party size, and a button that opens the booking page. Waitlist seats are yellow, instant seats are green.

If the platform supports checkout — TableCheck, Pocket Concierge, Resy — you can opt into booking, but leave that off until you have watched for a while. The alert alone is what gets most people their table.