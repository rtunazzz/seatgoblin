---
layout: docs
title: Auto-checkout
description: "How SeatGoblin books a matching table on its own: turning it on, sessions and cards, what happens on failure, and the state it keeps so it never books twice."
permalink: /auto-checkout/
---

# Auto-checkout

With auto-checkout on, the watcher books the first matching table instead of waiting for you to tap the link. Only turn it on when your targets and filters describe a table you would take without looking.

See [Providers]({{ '/providers/' | relative_url }}) for which can book; each such page's Checkout section says what it needs.

## Turn it on

```json
"booking": { "enabled": true, "pay": true }
```

Put it on a shop, or at the top level for every shop that can book. `AUTO_BOOK=1` and `AUTO_PAY=1` in the environment do the same. All four affect only the watcher. Turning it on for a monitor-only shop is a startup error.

| Field | Meaning |
|---|---|
| `enabled` | Lets the watcher start a checkout. |
| `pay` | Lets that checkout confirm. Without it the checkout stops where the provider page's Checkout section says. |
| `courseId` | The course to book. Default: the shop's `course`. |
| `country`, `postalCode` | TableCheck billing fields, when the form asks. `CARD_COUNTRY` and `CARD_POSTAL_CODE` win. |

Checkout posts to the same webhook as alerts; without it set, a checkout posts nothing. The "Watcher started" post names every shop with checkout on, and whether it pays.

## What the watcher does

On a matching slot, the watcher posts "Booking now" and runs one checkout. It never picks a waitlist seat.

One checkout per process. Whatever the result, the watcher goes back to alerts only, so a bad card cannot make a string of holds. A restart arms checkout again only when the [checkout claim](#one-checkout-per-config) is gone.

- **Booked.** The confirmation posts in bright green with the reservation, price, card's last four digits and cancellation policy. The watcher then [exits]({{ '/running/#systemd' | relative_url }}).
- **Hold or preview only** (no `pay`). The held seat stays quiet; other new slots alert as usual.
- **Anything else.** The slot alerts with its booking link and a warning that checkout did not confirm it.

A seating the watcher tried or already alerted you to is never checked out, at any party size, even across restarts: checkout only acts on tables that are new to it.

## One checkout per config

Every watcher on a config, and every `book --pay` run on it, shares one checkout claim: `claims/checkout.json` beside `state.json`. A checkout creates it just before it starts, recording the shop, date, time, process and start time, and only one process can. Where the kernel permits, it also records start identity for both the claiming watcher and its checkout child, so a restart can recognize a live orphan without mistaking a reused pid for that process. Without that identity, pid-only liveness expires after 20 minutes; an exactly identified child can run longer. If procfs is unavailable, a pid signal is the fallback, and a process that exists but cannot be signalled (`EPERM`) stays fail-closed as running. The seating a checkout tries counts as alerted from then on, so no watcher on the config tries it again. While the file exists, every watcher on that config only alerts, logs `checkout-paused` once with the file's path, and says at start that checkout is off, with the path and the claim's status. Dry runs and `--mock` rehearsals never take it.

How the checkout ends decides what happens to the file:

- **Nothing was paid or sent** (exit 3 or 4): the file is deleted and the next match may check out.
- **Booked, held, or prepared** (exit 0): the file stays, marked `booked`, `held` for a real hold, or `prepared` for a read-only provider prepare. Nothing on this config checks out again until you delete it.
- **Anything else** (exit 1 or 2, a stop, a crash): the file stays, and every start posts "Automatic checkout paused — outcome unknown" with its path. A running watcher posts the same warning once if recovery moves a queued unknown into the claim. Check the provider's reservations and your card, then delete the file.

While the checkout that took the file is still running (3-D Secure can take minutes), a start reports it as running instead; leave the file alone. This includes a live checkout orphaned by a SIGKILLed watcher. Once both watcher and child are dead, the same unknown-outcome recovery applies. A status change alone does not release delivery: if the claiming watcher is still alive, its pending alert remains its own.

A state file from before checkout claims may contain several unknown payments, including payments for dates that have passed. They move into the claim oldest first. Resolve and delete that claim: the next unknown becomes the claim immediately before any new checkout, without waiting for a restart. The new claim is checked against the durable queue again after it is taken, so deleting the previous claim in that window cannot start a payment. Checkout stays off until every one has been reconciled; none is discarded or assumed unpaid.

The file is never removed on its own, and a process dying does not release it.

## Alerts that must not be lost

The watcher records each checkout attempt and its alert before the checkout runs. If Discord is down or the process dies, the alert is sent on the next run without a second checkout. On every poll, a running replacement checks the current claim and adopts a matching orphaned alert once both the checkout child and original claiming watcher are dead, even if no earlier poll saw the checkout running. It emits the paused warning once when it adopts. A watcher with such an alert waiting and no webhook set refuses to check out again. A concurrent watcher that started before any checkout alert also preserves it when saving its own state, including a hold-only alert orphaned with its checkout; only delivery or a known outcome clears it.

These records hold only what the alert shows and the public booking page. Never tokens, cookies, review URLs or card data.

## Book by hand

`seatgoblin-cli book` (`bun src/book.mjs`) runs one checkout for one slot of a configured shop. It is what the watcher runs, and it ignores `booking.enabled` and `booking.pay`. The [CLI page]({{ '/cli/#book' | relative_url }}) has its flags and exit codes.

```bash
bun src/book.mjs --shop your-shop-slug --date 2027-01-15 --epoch 1799999999 --party 2
```

It always runs against the live site. Without `--pay` it stops short of paying, but a TableCheck run still makes a real hold. With `--pay` it takes the [checkout claim](#one-checkout-per-config) and keeps or deletes it by the same rules, or exits 4 without booking while another checkout holds it.

## 3-D Secure

If the card issuer asks for 3-D Secure, the checkout opens a visible Chromium window with the same session and waits up to 10 minutes for you to finish the challenge. It needs Playwright, which SeatGoblin never installs. Add it in the same scope as SeatGoblin:

```bash
bun add -g playwright && bunx playwright install chromium
```

Without a display or Playwright, a challenge ends the checkout with exit code 2 and the hold is released.
