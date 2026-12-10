---
layout: default
title: "Auto-Checkout: Holds, Card Tokenization, and 3-D Secure"
description: "How SeatGoblin's optional checkout books a watched slot: holds and forms for TableCheck, default-card booking for Pocket Concierge, book tokens for Resy, and the 3-D Secure wall."
permalink: /auto-checkout/
---

# Optional checkout module

`src/book.mjs` books one slot and can charge a card. It is opt-in and the watcher works without it.

Checkout is **HTTP first**. A visible browser is only opened when TableCheck's card issuer asks for 3-D Secure. Pocket Concierge and Resy never open one.

## Providers

| Provider | Prepare | Confirm | Auth |
|---|---|---|---|
| TableCheck | hold + review form | GMO token + `PUT /reserve/review` | customer/card env |
| Pocket Concierge | `availabilitySearch` match, default card, reservation terms | `reservationCreate` | `pocketconcierge.session.json` |
| Resy | `/3/details` → short-lived `book_token` | `/3/book` | `resy.session.json` |

Sessions come from `node tools/login.mjs --provider <name>` and are written 0600. A missing or expired session exits `3` before any write.

## Pocket Concierge

`prepare` re-reads `availabilitySearch(venueId, date)`, matches the seat by start time and course, and (when the public list no longer has it) checks `secretAvailabilitySearch(venueId)` for a just-released secret seat. It uses the default card on file; it never adds or changes a card. The notification includes the course price and the restaurant's `reservationTerms` so the cancellation policy is visible before `--pay`.

`confirm` sends `reservationCreate` with `secretSeatId`, `courseId`, `creditCardId`, `seatingType`, `serviceType`, and `numberOfPeople`. Waitlist seats are refused, not joined.

## Resy

`prepare` resolves the venue id (numeric or slug), re-runs `/4/find` if the slot did not come from the watcher, and calls `/3/details` for a `book_token` and the cancellation policy. `confirm` posts the token to `/3/book`; if the booking requires a payment method, `RESY_PAYMENT_METHOD_ID` must name an existing saved card. Resy's Tokyo catalogue is TableCheck inventory and has no first-party slots; use the `tablecheck` provider in Tokyo.

## What was verified

On a live TableCheck restaurant (prepaid courses, GMO gateway):

| Step | Result |
|---|---|
| `GET /shops/<shop>/reserve` | Form, course list, and required questions |
| `GET /shops/<shop>/menu_items` | JSON of courses available for the date and party size |
| `POST /shops/<shop>/reserve/create` | 302 to `/reserve/review`; a hold starts |
| Hold | Review page showed `Time Remaining to Confirm: 5:00` |
| Review URL | Session-bound: a clean browser redirects to `/reserve` |
| `GET /payment_gateways_v2?brand=visa` | `{ gateway: "gmo", encryption_public_key, is_3ds: true }` |
| GMO token | `src/gmo.mjs` returns `resultCode: "000"` for a mock PAN |
| `PUT /reserve/review` | 303 back to review with “Failed to create Payment” for the mock PAN — no booking, no charge |
| 3-D Secure | Not exercised end-to-end; a challenge opens the browser and waits for a human |

These are shop/gateway-dependent. Treat them as behavior to test, not a contract.

Only the common legacy storefront is automated. Slots detected through the v2 hub are monitoring-only and cannot enter this checkout path. A non-GMO gateway or required free-text/radio questions fail with a clear error instead of guessing.

## Flow

1. Load the reserve page and read the form, courses, and required questions.
2. Ask `/menu_items` which course is available for the exact epoch and party size.
3. Submit `reserve/create` → 302 to `reserve/review` (hold, usually ~5 min).
4. Read the review form and `payment_gateways_v2` (`brand`, `encryption_public_key`, gateway id).
5. Tokenize the card with [GMO's mul-pay flow](#gmo-tokenization) and `PUT /reserve/review`.
6. If TableCheck redirects outside `tablecheck.com`, that is 3-D Secure: open a visible Playwright window with the same cookies and wait for the human.
7. Confirmation text or a `/complete` URL means booked. “Failed to create Payment” / “not yet booked” means the attempt failed and the hold expires.

The course is date-scoped. `book.mjs` picks the visible `prepay_required` course whose `data-min-time-cutoff-at` / `data-max-time-cutoff-at` range contains the slot, preferring “regular” over “advance”. Override with `--course <menuItemId>` or `COURSE_ID`.

## GMO tokenization

The browser SDK at `https://static.mul-pay.jp/ext/js/token.js` does not use a secret. `src/gmo.mjs` reproduces it with Node's `crypto`:

1. `cardno|expire|securitycode|holdername|tokennumber`
2. AES-128-CBC with `PBKDF2("SecretPassphrase", salt, 100 iters, SHA-1)`, random 16-byte IV and salt.
3. RSA-PKCS1 encryption of `iv=<hex>&salt=<hex>` with the public key embedded in `token.js`.
4. `seal = SHA1(publicKey|rsaKey|encrypted|callback)`.

The captured request from the live shop is a unit test (`test/gmo.test.mjs`); the seal matches byte-for-byte. A live mock-PAN tokenization returns `resultCode: "000"`.

## Why there is no “hold + link” mode

The review/payment page is tied to the session that created it. Sending its URL to a phone redirects to the reserve page, so a plain Discord link cannot finish payment. Auto-pay must happen in the same session. Account login + a saved card is the only way to make a hold reachable from another device (not implemented here).

## Requirements

- A card. Every course in the verified shop was `prepay_required`; there was no free or pay-at-venue path.
- Customer name, phone, and email.
- Playwright **only for 3-D Secure**. A non-3DS card completes without a browser.
- A human near the machine when 3-D Secure is triggered; the browser is opened visibly and the watcher waits up to 10 minutes.

## Run

Mock card (creates a real unpaid hold, expected payment failure, no charge):

```bash
node src/book.mjs --config config.json --shop your-shop-slug --date 2027-01-10 --epoch 1799553600 --pay --mock
```

Real card:

```bash
CUSTOMER_FIRST=... CUSTOMER_LAST=... CUSTOMER_PHONE=... CUSTOMER_EMAIL=... \
CARD_NUMBER=... CARD_EXP_MONTH=12 CARD_EXP_YEAR=2030 CARD_CVC=123 CARD_NAME="..." \
node src/book.mjs --config config.json --shop your-shop-slug --date 2026-12-08 --epoch 1796698800 --party 2 --pay
```

`--shop` defaults to the first configured shop. Course selection, party size, and booking settings come from that shop's entry. `CARD_COUNTRY` and `CARD_POSTAL_CODE` override the billing fields when needed.

Environment variables:

`CUSTOMER_FIRST`, `CUSTOMER_LAST`, `CUSTOMER_PHONE`, `CUSTOMER_EMAIL`, `CARD_NUMBER`, `CARD_EXP_MONTH`, `CARD_EXP_YEAR`, `CARD_CVC`, `CARD_NAME`, `CARD_COUNTRY`, `CARD_POSTAL_CODE`.

Keep them in a chmod-600 env file, not in the repo. The script never logs the full card number.

## Confirmation embed

A confirmed booking posts one embed from `book.mjs`: restaurant name, date, time, party, course, price, card last four, the provider's reservation id when it returns one, the cancellation policy, the shop photo as a thumbnail, and a link button to the reservation. Bright green, footer names the platform.

It is sent only when the webhook env var is set, and only after the provider confirms — a hold or a prepared booking still gets the warning embed, not this one.

## Exit codes

- `0` — confirmed with `--pay`, or a hold was created without `--pay`.
- `1` — failed (slot gone, validation, tokenization, decline, unexpected page, unconfirmed result). The hold expires automatically.
- `2` — 3-D Secure was required but not completed (no browser, closed, or timed out). The hold expires automatically.
- `3` — the provider session is missing or expired. Run the login command from the alert.

## Watcher integration

```json
"booking": { "enabled": true, "pay": true }
```

or `AUTO_BOOK=1 AUTO_PAY=1`. On a matching slot the watcher spawns `book.mjs`, marks the slot attempted, and exits only on a confirmed code 0 with `pay: true`. A hold-only code 0 or a failure blocks further booking attempts; later polls fall back to notifications, so one bad card cannot create a string of holds.
## Reversed, not shipped

Two providers have a fully mapped HTTP booking flow that `book.mjs` does not drive yet. Both are written down here so the next pass starts from verified endpoints rather than guesses.

**Tabelog** — no captcha, no password. The booking form authenticates by email:

1. `POST /en/booking/form_mail_auth/create` with `mail_address`; follow the transition form to `/en/booking/form_mail_auth/confirm`.
2. `POST /en/booking/form_mail_auth/show` with `passcode` and `X-CSRF-Token`; the address may be new, the account is created after the reservation.
3. `POST /en/booking/form_yoyaku_user/new` — guest details (`mei`, `sei`, `country_code_id`, `tel`).
4. `POST /en/booking/form_credit_card/new` — card page.
5. Tokenize at `https://api3.veritrans.co.jp/4gtoken` with the `token_api_key` embedded in the page (`{ token_api_key, card_number, card_expire: "MM/YY", cardholder_name, security_code }`).
6. `POST /en/booking/form_booking/confirm`, then `POST /en/booking/form_booking/create`.

Every Tabelog booking seen so far requires a card, so checkout cannot be tested without one.

The chain was replayed to the review page both over plain HTTP and in a real Chromium. The review page renders, the checkboxes enable, and the browser submits its own form payload — and `form_booking/create` answers **400 with an empty body** in both cases. That rules out a payload we reconstructed wrong: the last step is rejected server-side, most plausibly when it authorizes the card. Treat it as unverified until it runs with a real card.

**Hot Pepper** — Recruit ID over OIDC, then a plain form:

1. The reserve link redirects to `point.recruit.co.jp`; signup is email + password + profile, then a 6-digit email code (`doPstAuthChkMb`).
2. Hot Pepper rejects disposable email domains at `CSP/cpw030/doAddMember`.
3. The reserve form posts to `/CSP/pnrf10/doConfirm` with `RDT`, `RTM`, `RPN`, `SP`, `CN`, `RSI`, `paymentKbn`, name, tel, email. `tel` must be a valid Japanese number.

Not wired up because both flows end in a real reservation and neither has a safe test card path.

Set it up with the [README](https://github.com/rtunazzz/seatgoblin#readme), or read the [monitor overview]({{ site.baseurl }}/) first.
