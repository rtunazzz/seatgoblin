# Optional checkout module

`src/book.mjs` drives the real TableCheck checkout with Playwright. It is opt-in, needs a card, and can charge you. The watcher works without it.

## What was verified

On a live TableCheck restaurant (prepaid courses, GMO gateway):

| Step | Result |
|---|---|
| `POST /shops/<shop>/reserve/create` | 302 to `/reserve/review`; a hold starts |
| Hold | Review page showed `Time Remaining to Confirm: 4:58` |
| Inventory | The held slot flipped `available: false` and returned after expiry |
| Review URL | Session-bound: a clean browser redirects to `/reserve` |
| Payment | `PUT /reserve/review` after a GMO token |
| Mock PAN | Token was issued, server answered 303 with “Failed to create Payment” — no booking, no charge |
| 3-D Secure | Not exercised; if the gateway challenges, unattended payment stops |

These are shop/gateway-dependent. Treat them as behavior to test, not a contract.

## Flow

1. Load the reserve page, select date, exact epoch, party size.
2. Tick the required course questions and the venue note.
3. Submit → review page (hold starts, usually ~5 min).
4. Accept the cancellation policy, fill card fields.
5. Submit; the gateway tokenizes the card and the server charges/confirms.

The course is date-scoped. `book.mjs` picks the visible `prepay_required` course whose `data-min-time-cutoff-at` / `data-max-time-cutoff-at` range contains the slot. Override with `--course <menuItemId>` or `COURSE_ID`.

## Why there is no “hold + link” mode

The review/payment page is tied to the browser session. Sending its URL to a phone redirects to the reserve page, so a plain Discord link cannot finish payment. Auto-pay must happen in the same session. Account login + a saved card is the only way to make a hold reachable from another device (not implemented here).

## Requirements

- A card. Every course in the verified shop was `prepay_required`; there was no free or pay-at-venue path.
- Customer name, phone, and email.
- A card that does not require interactive 3-D Secure, or a human available to finish the challenge.

## Run

Mock card (creates a real unpaid hold, expected payment failure, no charge):

```bash
node src/book.mjs --config config.json --shop your-shop-slug --date 2027-01-10 --epoch 1799553600 --pay --mock
```

Real card:

```bash
CUSTOMER_FIRST=... CUSTOMER_LAST=... CUSTOMER_PHONE=... CUSTOMER_EMAIL=... \
CARD_NUMBER=... CARD_EXP_MONTH=12 CARD_EXP_YEAR=2030 CARD_CVC=123 CARD_NAME="..." \
node src/book.mjs --config config.json --shop your-shop-slug --date 2026-12-08 --epoch 1796698800 --pay
```

`--shop` defaults to the first configured shop. Course selection, party size, and booking settings come from that shop's entry.

Environment variables:

`CUSTOMER_FIRST`, `CUSTOMER_LAST`, `CUSTOMER_PHONE`, `CUSTOMER_EMAIL`, `CARD_NUMBER`, `CARD_EXP_MONTH`, `CARD_EXP_YEAR`, `CARD_CVC`, `CARD_NAME`.

Keep them in a chmod-600 env file, not in the repo. The script never logs the full card number.

## Exit codes

- `0` — confirmed with `--pay`, or a hold was created without `--pay`.
- `1` — failed (validation, decline, unexpected page, unconfirmed result).
- `2` — 3-D Secure challenge.

## Watcher integration

```json
"booking": { "enabled": true, "pay": true }
```

or `AUTO_BOOK=1 AUTO_PAY=1`. On a matching slot the watcher spawns `book.mjs`, marks the slot attempted, and exits only on a confirmed code 0 with `pay: true`. A hold-only code 0 or a failure blocks further booking attempts; later polls fall back to notifications, so one bad card cannot create a string of holds.
