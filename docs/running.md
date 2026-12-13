---
layout: docs
title: Running it
description: "Keep SeatGoblin running under systemd, and what it writes next to its config: state, claims, logs, and sessions."
permalink: /running/
---

# Running it

A watcher that died at 08:50 looks exactly like "no tables today". Run it under systemd so a crash or reboot brings it back.

## systemd

`deploy/seatgoblin.service` is a user unit. Its comments show the `ExecStart` for a clone and for an installed package.

```bash
mkdir -p ~/.config/systemd/user
cp deploy/seatgoblin.service ~/.config/systemd/user/
$EDITOR ~/.config/systemd/user/seatgoblin.service   # WorkingDirectory, EnvironmentFile, ExecStart
systemctl --user enable --now seatgoblin
journalctl --user -u seatgoblin -f
```

Run `loginctl enable-linger $USER` once if it should keep running while you are logged out.

The unit restarts the watcher after a crash. It stays stopped after a clean exit: a confirmed paid booking, the stop time, every date passed, or a `SIGINT`/`SIGTERM`.

A signal during a checkout stops the checkout first. It is killed if it has not exited after 5 seconds, or at once on a second signal.

## The .env file

systemd's `EnvironmentFile` is the only thing that reads `.env`. Copy `.env.example` and fill in the webhook. Bun's own `.env` loading is off for the installed commands and for `bun` runs from the clone root (`bunfig.toml`). For a manual run, export the variables yourself. A `bun <path>/src/...` run from another directory needs `--no-env-file`, or Bun reads that directory's `.env`.

The commands start with `#!/usr/bin/env -S bun --no-env-file`, which needs GNU coreutils 8.30+ or BSD `env` (not BusyBox).

## Files next to the config

Watcher files live in the directory that holds `config.json`, never inside the install. A config-free `discover --url --save` report instead goes to `./data/`:

| File | What it is |
|---|---|
| `state.json` | What was alerted, what checkout tried, and what each slot was last seen doing. A restart picks up from it. |
| `watcher.log` | JSON lines, one per event. `--log` renames it. `booking.log` is the checkout's. |
| `claims/` | `checkout.json`, the [checkout claim]({{ '/auto-checkout/#one-checkout-per-config' | relative_url }}) while a checkout runs or needs you. |
| `<provider>.session.json` | A saved sign-in, written by `seatgoblin-cli login`. Mode `0600`, never a password. |
| `data/` | Reports saved by configured `discover`, or by URL discovery with `--save`. |

## Two watchers on one state file

Two configs in one directory, or two watchers on one config, share `state.json` and `claims/`. Both may run, but each posts its own alerts, so you get duplicates. Each save keeps the slots the other already alerted or tried, and leaves a checkout warning still waiting to the watcher whose checkout is running; a stale writer carries every other waiting warning without adopting it, so an orphaned alert survives until a running watcher adopts it after both the child and original watcher stop or a later run delivers it. Slot and offer observations go to the last one to save. They share one [checkout claim]({{ '/auto-checkout/#one-checkout-per-config' | relative_url }}), so only one of them ever checks out. Give each config its own directory.

## The state file

The watcher checks `state.json` strictly when it starts and before every save. If the file is not valid JSON or has an entry it cannot read, startup or that save stops with an error and leaves the file untouched rather than reset it, because it holds alerts not yet delivered and, in a file from before the `claims/` directory, which payments may have gone through. Repair it or restore it. A readable older file is converted as [checkout recovery]({{ '/auto-checkout/#one-checkout-per-config' | relative_url }}) describes: attempted seatings count as alerted, and unknown payments, past-date ones included, become the claim oldest first while the rest stay queued. Ordinary saves carry the queue currently on disk, so a stale watcher cannot restore an already-reconciled payment.

Alerted slot keys and observations for dates that have passed in every shop's timezone are dropped on their own. Queued unknown payments are never dropped by date.
