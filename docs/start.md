---
layout: docs
title: Getting started
description: "Install SeatGoblin, write a first config, and get your first alert."
permalink: /start/
---

# Getting started

## You need

- [Bun](https://bun.sh) 1.4.1 or newer, on any platform it supports. A small VPS or a Raspberry Pi is enough.
- A notification target: a Discord webhook, Telegram bot token and chat id, or ntfy publish URL. Treat it like a password. [Notifications]({{ '/configuration/#notifications' | relative_url }}) has the environment variables.

## Install

Clone the repository, or install the commands from it, as the [README](https://github.com/rtunazzz/seatgoblin#install) shows. This guide uses the clone form, run from the repository root; the [CLI page]({{ '/cli/' | relative_url }}) maps each command to its installed name.

## Write a config

```bash
cp config.example.json config.json
```

Open `config.json` and replace the shop with the booking page you keep refreshing:

```json
{
  "shops": [
    {
      "shop": "https://www.tablecheck.com/en/shops/your-shop-slug/reserve",
      "partySize": 2,
      "targets": [{ "days": 30, "weekdays": ["fri", "sat"], "after": "18:00" }]
    }
  ]
}
```

The URL tells SeatGoblin which platform it is. This entry watches Friday and Saturday evenings for the next 30 days, for two people. [Configuration]({{ '/configuration/' | relative_url }}) covers every shared field. Each [provider page]({{ '/providers/' | relative_url }}) says what its `shop` takes.

To draft that shop entry from a URL instead:

```bash
bun tools/setup.mjs "https://www.tablecheck.com/en/shops/your-shop-slug/reserve" \
  --days 30 --party 2 --after 18:00 --timezone Asia/Tokyo
```

Copy `data.draft` from the JSON result into `shops`. Setup validates the entry but does not write a config, sign in, or book. Its [`needs` and `limitations`]({{ '/cli/#setup' | relative_url }}) say what still needs attention.

For a TableCheck shop, discovery can inspect one exact date directly from the same URL before you run the watcher:

```bash
bun tools/discover.mjs --url "https://www.tablecheck.com/en/shops/your-shop-slug/reserve" \
  --date 2027-01-15 --party 2 --json
```

The result includes available epochs, courses and required checkout questions. URL discovery writes nothing unless you pass `--save`; see [discover]({{ '/cli/#discover' | relative_url }}) for configured shops and output options.

## Try it

```bash
bun src/watch.mjs --once --dry-run
```

One check, printed instead of posted ([flags]({{ '/cli/#seatgoblin' | relative_url }})).

## Run it

```bash
export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
bun src/watch.mjs
```

A "Watcher started" post should arrive within seconds. If it does not, the notification target is wrong, not the shop.

To keep it running through crashes and reboots, use the systemd unit in [Running it]({{ '/running/' | relative_url }}).

## When nothing alerts

- **The date is not released yet.** Most restaurants publish a fixed number of days ahead. An unreleased date looks the same as a full one.
- **Your filters are too tight.** A narrow `after`/`before` window or a `filter` can exclude every slot. Run `--once --dry-run` to see what is found.
- **A check is failing.** Read `watcher.log` next to your config. A shop that fails three checks in a row also posts "Shop checks failing".
