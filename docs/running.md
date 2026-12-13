---
layout: docs
title: Running it
description: "Keep SeatGoblin running under systemd, and what it writes next to its config: state, logs, the lock, and sessions."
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

Everything lives in the directory that holds `config.json`, never inside the install:

| File | What it is |
|---|---|
| `state.json` | What was alerted, what checkout tried, and what each slot was last seen doing. A restart picks up from it. |
| `watcher.log` | JSON lines, one per event. `--log` renames it. `booking.log` is the checkout's. |
| `seatgoblin.pid` | The pid of the running watcher, for your information only. |
| `<provider>.session.json` | A saved sign-in, written by `seatgoblin-cli login`. Mode `0600`, never a password. |
| `data/` | Reports saved by `discover`. |

## One watcher per state file

Every run except `--once --dry-run` takes a lock on `state.json` before it reads anything. A second run against the same state exits with `already running as pid N`. Two configs in one directory share `state.json`, so they cannot run at once; give each its own directory.

The lock is a Linux abstract socket, released by the kernel when the process dies. There is no fallback on other systems: they refuse to start.

## The state file

The watcher checks `state.json` strictly when it starts. If the file is not valid JSON or has an entry it cannot read, the watcher stops and names the file rather than reset it, because that file records which payments may have gone through. Repair it, restore it, or move it away to start fresh. An `unknown` entry has its own recovery steps in [Auto-checkout]({{ '/auto-checkout/#unknown-payment-outcome' | relative_url }}).

Entries for dates that have passed in every shop's timezone are dropped on their own.
