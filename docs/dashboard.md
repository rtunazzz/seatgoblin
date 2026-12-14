---
layout: docs
title: Dashboard
description: "Inspect watcher freshness, targets, saved slots, alerts, and checkout claims through a read-only loopback web page."
permalink: /dashboard/
---

# Dashboard

The dashboard is a read-only, server-rendered view of a running watcher's existing files. It has no client JavaScript, external assets, runtime dependencies, or build step.

```bash
seatgoblin-cli dashboard --config config.json --port 8787
# From a clone:
bun tools/cli.mjs dashboard --config config.json --port 8787
```

It listens only on `127.0.0.1`, on port **8787** by default, and prints the actual bound URL. `--port 0` chooses a free port, which is useful for tests. Open the printed URL; stop the server with `Ctrl-C`. The page refreshes every 30 seconds and reloads its inputs for each request.

## What it shows

- **Watcher freshness** comes from the latest `check` or `check-failed` event in `watcher.log`. A recent completed check is reported as such, not as proof of provider health. A check older than five minutes or three configured poll intervals, whichever is longer, is stale and therefore **Unknown**. An absent log, a timestamp too far in the future, or a newly started run without a new check is also unknown. A later `stop` is shown instead. A new dry run cannot borrow an older run's check, and a dry-run check explicitly says that it did not save observations or deliver alerts. `state.updatedAt` never establishes watcher freshness.
- **Shops and targets** come from the validated config, including currently expanded dates, party sizes, filters, and automatic-checkout/payment flags. Shop health is only the latest `shop-failing` or `shop-recovered` transition in the current run. Otherwise it is unknown. Raw errors, failure streaks, provider deferral deadlines, and next-poll times are not available.
- **Last-observed available slots** come from available records in `state.json` that still match a current date target, party size, time window, waitlist setting, and minimum notice. They are labeled seen, attempted when the claim, legacy ledger, or bounded recent booking log identifies an attempt, and pending when an alert is waiting. The state save time is shown honestly; these records do not prove that a table is still available. Observation keys do not contain meal or price, so those two filters cannot be reapplied and the page says so when relevant.
- **Pending and delivered alerts** come respectively from `claims/alerts/` (and the `pending` list of an older `state.json` no watcher has converted yet) and recent allowlisted `notified` events. A pending alert is marked as an unknown checkout outcome while the checkout claim says so.
- **Checkout claim and booking events** show the current claim's safe seating fields, whether a started claim appears live, and recent allowlisted booking events. Claim guidance is copy-only: verify the provider outcome before manually removing `claims/checkout.json` as described in [Auto-checkout]({{ '/auto-checkout/#one-checkout-per-config' | relative_url }}). The dashboard never clears it.

The log projection reads at most the final 256 KiB and keeps at most 500 supported events. Older transitions or events outside that tail are unknown. Older watcher events identify a shop only by id, so health cannot be attributed when two configured providers use the same id.

## Security and read-only boundaries

Each request reads only:

1. the selected config JSON;
2. `state.json` beside it;
3. the config's `claims/checkout.json` and `claims/alerts/` (following the same state-file identity as the watcher);
4. the bounded tail of `watcher.log` beside it.

It never opens `.env`, provider session files, `booking.log`, or other logs. It does not read notification credentials or provider responses, and it never calls provider, notification, login, checkout, hold, card, payment, config-writing, or systemd functionality. State is parsed and validated without `openState`, so older files are not migrated and malformed files are not repaired or overwritten.

Log event names and individual fields are allowlisted. Error, reason, stack, message, path, pid, token, URL, and all unknown fields are discarded. Raw log lines are never rendered. Claim paths are shown only as `claims/checkout.json`, and absolute paths are not included in the HTML. Every dynamic HTML value, including shop names, is escaped.

Only `GET /` succeeds. Other paths return 404 and every other method returns 405 with `Allow: GET`. The `Host` header must name `127.0.0.1`, `localhost`, or `::1`; this is required even though the socket itself is IPv4 loopback only. Responses use `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and a CSP that permits only the inline stylesheet, with no scripts, forms, frames, or external resources.

## Limitations and failures

There are no book, retry, pay, clear-claim, configuration, session, or service controls. In particular, this first slice does not execute claim recovery; that is a separate operator decision.

Missing state, claim, or log data produces an honest empty or unknown section: an absent `state.json` or `watcher.log` renders the documented empty or unknown statements. A file that exists but cannot be read or parsed is different: `state.json` then makes saved slots **Unavailable**, an unreadable file in `claims/alerts/` makes pending alerts **Unavailable**, and `watcher.log` makes watcher freshness unknown and delivered alerts and booking events **Unavailable**. No section ever claims that nothing exists while its source could not be read. A claim is **Unreadable**, and checkout should be treated as paused, whenever an entry exists at `claims/checkout.json` that cannot be read as a claim, including a truncated, non-object, or empty JSON body or a dangling symlink; the entry still blocks checkout. Only a proven absence says no claim exists. Malformed supported log lines are ignored and counted. Nothing is overwritten. An invalid config prevents startup; if it becomes invalid while the server is running, requests return 503 rather than silently showing stale data.
