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

Checkout posts to the same notification targets as alerts; with none set, a checkout posts nothing. The "Watcher started" post names every shop with checkout on, and whether it pays.

## What the watcher does

On a matching slot, the watcher posts "Booking now" and runs one checkout. It never picks a waitlist seat.

One checkout per process. Whatever the result, the watcher goes back to alerts only, so a bad card cannot make a string of holds. A restart arms checkout again only when the [checkout claim](#one-checkout-per-config) is gone.

- **Booked.** The confirmation posts in bright green with the reservation, price, card's last four digits and cancellation policy. The watcher then [exits]({{ '/running/#systemd' | relative_url }}).
- **Hold or preview only** (no `pay`). The seat stays quiet; other new slots alert as usual.
- **Anything else.** The slot alerts with its booking link and a warning that checkout did not confirm it.

A seating the watcher tried or already alerted you to is never checked out, at any party size, even across restarts: checkout only acts on tables that are new to it.

## One checkout per config

Every watcher on a config, and every `book --pay` run on it, shares one checkout claim: `claims/checkout.json` beside `state.json`. A checkout creates it just before it starts, recording the shop, date, time, process and start time, and only one process can. The seating it tries counts as alerted from then on, so no watcher on the config tries it again. While the file exists, every watcher on that config only alerts, logs `checkout-paused` once with the file's path, and says at start that checkout is off, with the path and the claim's status. Dry runs and `--mock` rehearsals never take it.

How the checkout ends decides what happens to the file:

- **Nothing was paid or sent** (exit 3 or 4): the file is deleted and the next match may check out.
- **Booked, or stopped before paying** (exit 0): the file stays, marked `booked`, or `held` for a run without `pay` that stopped at its hold or preview. Nothing on this config checks out again until you delete it.
- **Anything else** (exit 1 or 2, a stop, a crash): the file stays, and every start posts "Automatic checkout paused — outcome unknown" with its path. Check the provider's reservations and your card, then delete the file.

While the checkout that took the file is still running (3-D Secure can take minutes), a start reports it as running instead; leave the file alone. The file names both the watcher and its checkout process, so a checkout that outlived a killed watcher still reports as running.

The file is never removed on its own, and a process dying does not release it.

## Alerts that must not be lost

The watcher records each checkout attempt before the checkout runs, and writes its alert to `claims/alerts/`, one file per seating, deleted once delivered. If it is not delivered (see [Notifications]({{ '/configuration/#notifications' | relative_url }})) or the process dies, the alert goes out on the next check of any watcher on the config, without a second checkout. One watcher posts it: each renames the file to its own before posting, and only the one whose rename succeeds sends it. A watcher stopped mid-post hands the file back; one killed outright holds it for 15 minutes. The watcher whose checkout is still running keeps its own. While the checkout claim names that seating and its checkout could pay but neither booked nor stopped before paying, the alert warns that the payment outcome is unknown. A watcher with such an alert waiting and no notification target set refuses to check out again.

These records hold only what the alert shows and the public booking page. Never tokens, cookies, review URLs or card data; no checkout page URL (review, completion, 3-D Secure challenge) is ever posted or logged.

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
