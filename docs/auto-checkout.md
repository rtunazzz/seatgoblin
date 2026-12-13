---
layout: docs
title: Auto-checkout
description: "How SeatGoblin books a matching table on its own: turning it on, sessions and cards, what happens on failure, and the state it keeps so it never books twice."
permalink: /auto-checkout/
---

# Auto-checkout

With auto-checkout on, the watcher books the first matching table instead of waiting for you to tap the link. Only turn it on when your targets and filters describe a table you would take without looking.

Only providers in the "Monitor and checkout" group of the [provider list]({{ '/providers/' | relative_url }}) can book. Each of their pages has a Checkout section with what that provider needs: a saved sign-in, a card, or both.

## Turn it on

```json
"booking": { "enabled": true, "pay": true }
```

Put it on a shop, or at the top level for every shop. `AUTO_BOOK=1` and `AUTO_PAY=1` in the environment do the same for every shop that can book. All four affect only the watcher; a [manual run](#book-by-hand) pays only with `--pay`. Turning it on for a monitor-only provider is a startup error.

- `enabled` lets the watcher start a checkout.
- `pay` lets that checkout confirm. Without it the checkout stops short: a TableCheck checkout makes a hold that expires in about five minutes, and the others only read the price and terms and post them.

The "Watcher started" post names every shop with checkout on, and whether it pays.

## What the watcher does

On a matching slot, the watcher posts "Booking now" and runs one checkout. It never picks a waitlist seat.

One checkout per process. Whatever the result, the watcher goes back to alerts only, so a bad card cannot make a string of holds. Restart it to arm checkout again.

- **Booked.** The confirmation posts in bright green with the reservation, price, card's last four digits and cancellation policy. The watcher then exits; under systemd it stays stopped.
- **Hold or preview only** (no `pay`). The held seat stays quiet; other new slots alert as usual.
- **Anything else.** The slot alerts with its booking link and a warning that checkout did not confirm it.

A seating the watcher tried once is never tried again, at any party size, even across restarts. Nor is one it already alerted you to: checkout only acts on tables that are new to it.

## Unknown payment outcome

Before a paying checkout starts, the watcher writes an `unknown` entry to `state.json`. It is cleared when the checkout confirms, or when it is clear nothing was paid. If the checkout times out, crashes, or ends in a way that might have gone through, the entry stays.

While it stays, nothing for that shop on that date is booked automatically, and every start posts "Automatic booking paused — payment outcome unknown". To clear it:

1. Stop the watcher.
2. Check the provider's reservations and your card.
3. Delete that one object from the `unknown` array in `state.json`. Leave everything else.
4. Start the watcher.

## Alerts that must not be lost

The watcher records each checkout attempt and its alert before the checkout runs. If Discord is down or the process dies, the alert is sent on the next run without a second checkout. A watcher with such an alert waiting and no webhook set refuses to check out again.

These records hold only what the alert shows and the public booking page. Never tokens, cookies, review URLs or card data.

## Book by hand

`seatgoblin-cli book` (`bun src/book.mjs`) runs one checkout for one slot of a configured shop. It is what the watcher runs, and it ignores `booking.enabled`. It confirms only with `--pay`; `booking.pay` and `AUTO_PAY` only tell the watcher to pass `--pay`. The [CLI page]({{ '/cli/#book' | relative_url }}) has its flags and exit codes.

```bash
bun src/book.mjs --shop your-shop-slug --date 2027-01-15 --epoch 1799999999 --party 2
```

Without `--pay` this is a dry rehearsal against the live site. TableCheck's `--mock` goes one step further: it uses a test card, so payment fails and nothing is charged.

## 3-D Secure

If the card issuer asks for 3-D Secure, the checkout opens a visible Chromium window with the same session and waits up to 10 minutes for you to finish the challenge. It needs Playwright, which SeatGoblin never installs. Add it in the same scope as SeatGoblin:

```bash
bun add -g playwright && bunx playwright install chromium
```

Without a display or Playwright, a challenge ends the checkout with exit code 2 and the hold is released.
