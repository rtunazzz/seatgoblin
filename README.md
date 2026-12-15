<p align="center">
  <img width="128" src="https://raw.githubusercontent.com/rtunazzz/seatgoblin/main/assets/icon.svg" alt="SeatGoblin icon">
</p>

<h1 align="center">SeatGoblin</h1>

<p align="center">
  A restaurant availability monitor. It watches booking platforms and posts to Discord, Telegram or ntfy the moment a table opens.
</p>

<p align="center">
  <a href="https://github.com/rtunazzz/seatgoblin/blob/main/LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2ea44f"></a>
  <img alt="Bun 1.4.1+" src="https://img.shields.io/badge/bun-1.4.1%2B-f9f1e1?logo=bun&logoColor=black">
</p>

<p align="center">
  <img width="100%" src="https://raw.githubusercontent.com/rtunazzz/seatgoblin/main/assets/social.png" alt="SeatGoblin: restaurant availability, watched">
</p>

You tell SeatGoblin which restaurants, dates, times and party sizes you want. It polls the same availability the booking page reads, harder around the morning release window, and sends an alert with a link to book when a table opens. It remembers what it sent, so restarts stay quiet, and it tells you again when a table that was gone comes back. One process watches any mix of platforms. On some of them it can also book the table for you.

**Documentation: <https://rtunazzz.github.io/seatgoblin/>**

## Requirements

- [Bun](https://bun.sh) 1.4.1 or newer, on any platform it supports. No other dependencies.
- A Discord webhook, a Telegram bot, or an ntfy topic.

## Install

Run from a clone:

```bash
git clone https://github.com/rtunazzz/seatgoblin.git
cd seatgoblin
```

Or install the `seatgoblin` and `seatgoblin-cli` commands. The package is not on a registry, so pack the clone and install the tarball:

```bash
mkdir -p ~/.cache/seatgoblin
bun pm pack --destination ~/.cache/seatgoblin
bun add -g ~/.cache/seatgoblin/seatgoblin-0.1.0.tgz
```

**Do not install a configured checkout by directory.** Bun copies the whole directory, including your `.env`, sessions, state and logs.

Config, state and logs live in the directory you run from, never inside the install.

## Quick start

```bash
cp config.example.json config.json
$EDITOR config.json                    # your restaurant's booking URL, dates, party size
bun src/watch.mjs --once --dry-run
export DISCORD_WEBHOOK_URL='https://discord.com/api/webhooks/...'
bun src/watch.mjs
```

Installed, the last command is `seatgoblin`. A "Watcher started" post confirms the target works. Telegram and ntfy: [Notifications](https://rtunazzz.github.io/seatgoblin/configuration/#notifications).

## Read next

- [Getting started](https://rtunazzz.github.io/seatgoblin/start/): the full first run.
- [Configuration](https://rtunazzz.github.io/seatgoblin/configuration/): dates, filters, polling, alerts.
- [Providers](https://rtunazzz.github.io/seatgoblin/providers/): what each platform takes, and which can book.
- [Auto-checkout](https://rtunazzz.github.io/seatgoblin/auto-checkout/): read before letting it book.
- [Hosting friends](https://rtunazzz.github.io/seatgoblin/hosting/): give friends an invite link to their own alert-only page.
- [CLI](https://rtunazzz.github.io/seatgoblin/cli/) and [Running it](https://rtunazzz.github.io/seatgoblin/running/): every command, systemd, and the files it keeps.

## Contributing

A provider is one module in `src/`, listed in `src/providers.mjs`, plus one page in `docs/providers/`. Run `bun test` before a PR. The repo rules are in [CLAUDE.md](https://github.com/rtunazzz/seatgoblin/blob/main/CLAUDE.md). Report security issues privately; see [SECURITY.md](https://github.com/rtunazzz/seatgoblin/blob/main/SECURITY.md).

## License

MIT. See [LICENSE](https://github.com/rtunazzz/seatgoblin/blob/main/LICENSE).
