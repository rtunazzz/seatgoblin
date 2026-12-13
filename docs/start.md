---
layout: docs
title: Getting started
description: "Install SeatGoblin, write a first config, and get your first Discord alert."
permalink: /start/
---

# Getting started

## You need

- [Bun](https://bun.sh) 1.4.1 or newer.
- Linux. The watcher locks its state file with a Linux-only socket, so on macOS and Windows only `--once --dry-run` works. A small VPS or a Raspberry Pi is enough.
- A Discord webhook: Server Settings → Integrations → Webhooks → New Webhook. Treat the URL like a password.

## Install

From a clone, run the commands from the repository root:

```bash
git clone https://github.com/rtunazzz/seatgoblin.git
cd seatgoblin
```

Or install the two commands, `seatgoblin` and `seatgoblin-cli`, from a packed tarball:

```bash
mkdir -p ~/.cache/seatgoblin
bun pm pack --destination ~/.cache/seatgoblin
bun add -g ~/.cache/seatgoblin/seatgoblin-0.1.0.tgz
```

Do not install a configured checkout by directory. Bun copies the whole directory, including your `.env`, sessions, state and logs.

The [CLI page]({{ '/cli/' | relative_url }}) maps each installed command to its `bun` form. This guide uses the clone form.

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

## Try it

```bash
bun src/watch.mjs --once --dry-run
```

This runs one check and prints what it would alert. It sends nothing and saves nothing.

## Run it

```bash
export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
bun src/watch.mjs
```

A "Watcher started" post should arrive within seconds. If it does not, the webhook is wrong, not the shop.

To keep it running through crashes and reboots, use the systemd unit in [Running it]({{ '/running/' | relative_url }}).

## When nothing alerts

- **The date is not released yet.** Most restaurants publish a fixed number of days ahead. An unreleased date looks the same as a full one.
- **Your filters are too tight.** A narrow `after`/`before` window or a `filter` can exclude every slot. Run `--once --dry-run` to see what is found.
- **A check is failing.** Read `watcher.log` next to your config. A shop that fails three checks in a row also posts "Shop checks failing".
