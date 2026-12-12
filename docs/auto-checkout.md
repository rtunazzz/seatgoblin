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

Sessions come from the login command (`bun tools/login.mjs`, or `seatgoblin-cli login` from an installed package) with `--provider <name>`, and are written 0600. A missing session, or one the provider rejects while `prepare` is still reading, exits `3` before any write.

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
7. Classify whitespace/case/punctuation-normalized clauses only against explicit provider-supported confirmation and payment-failure lists. A success-shaped URL such as `/reserve/complete` is not evidence: blank or unrecognized text there now remains unknown instead of being booked, a deliberately more conservative behavior change. Negative/incomplete status and confirmation plus failure are contradictory and remain unknown. Explicit English/Japanese payment failure without reservation evidence is known-unpaid, including on a completion URL; negated failure wording is not failure evidence. Explicit outcomes are evaluated before the generic `resreview-form` fallback, so a form cannot mask a gateway failure or contradiction. An otherwise unchanged review form still returns the non-definite “still on the review page” outcome.

The course is date-scoped. `book.mjs` picks the visible `prepay_required` course whose `data-min-time-cutoff-at` / `data-max-time-cutoff-at` range contains the slot, preferring “regular” over “advance”. Override with `--course <menuItemId>` or `COURSE_ID`.

## GMO tokenization

The browser SDK at `https://static.mul-pay.jp/ext/js/token.js` does not use a secret. `src/gmo.mjs` reproduces it with the `node:crypto` module:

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
- Playwright **only for 3-D Secure**. A non-3DS card completes without a browser. The package lists Playwright as an optional peer and installs nothing; when a card needs the challenge, add it next to SeatGoblin — the same global or project scope, because `book.mjs` resolves it from its own package — and download Chromium:

  ```bash
  bun add -g playwright && bunx playwright install chromium
  ```

  Playwright does not list Bun as a supported runtime. Under Bun 1.4.5, Playwright 1.65.2 launched Chromium, set the session cookies, loaded a page and read its text; the headed window a real challenge opens was not tried on a machine without a display.
- A human near the machine when 3-D Secure is triggered; the browser is opened visibly and the watcher waits up to 10 minutes.

## Run

Mock card (creates a real unpaid hold, expected payment failure, no charge):

```bash
bun src/book.mjs --config config.json --shop your-shop-slug --date 2027-01-10 --epoch 1799553600 --pay --mock
```

Real card:

```bash
CUSTOMER_FIRST=... CUSTOMER_LAST=... CUSTOMER_PHONE=... CUSTOMER_EMAIL=... \
CARD_NUMBER=... CARD_EXP_MONTH=12 CARD_EXP_YEAR=2030 CARD_CVC=123 CARD_NAME="..." \
bun src/book.mjs --config config.json --shop your-shop-slug --date 2026-12-08 --epoch 1796698800 --party 2 --pay
```

`--shop` defaults to the first configured shop. Course selection, party size, and booking settings come from that shop's entry. `CARD_COUNTRY` and `CARD_POSTAL_CODE` override the billing fields when needed.

Environment variables:

`CUSTOMER_FIRST`, `CUSTOMER_LAST`, `CUSTOMER_PHONE`, `CUSTOMER_EMAIL`, `CARD_NUMBER`, `CARD_EXP_MONTH`, `CARD_EXP_YEAR`, `CARD_CVC`, `CARD_NAME`, `CARD_COUNTRY`, `CARD_POSTAL_CODE`.

Keep them in a chmod-600 env file, not in the repo. The script never logs the full card number.

## Confirmation embed

A confirmed booking posts one embed from `book.mjs`: restaurant name, date, time, party, the provider's reservation id when it returns one, price, card last four, course, the cancellation policy, the shop photo as a thumbnail, and a link button to the reservation. Bright green, footer names the platform.

It is sent only when the webhook env var is set, and only after the provider confirms — a hold or a prepared booking still gets the warning embed, not this one.

## Exit codes

- `0` — confirmed with `--pay`, or a hold was created without `--pay`.
- `1` — failed with the outcome unknown: the request may have gone through (a timeout, an unexpected page, an unconfirmed result, a session the confirm call rejected, a malformed confirmation). The hold expires automatically.
- `2` — 3-D Secure was required but not completed (no browser, closed, or timed out). The hold expires automatically.
- `3` — the provider session is missing or expired, established before any write. Run the login command from the alert.
- `4` — failed before anything could be paid: the slot was gone, a required environment variable or saved card was missing, local validation failed just before dispatch, or the provider said outright that no payment or reservation was made.

## Watcher integration

```json
"booking": { "enabled": true, "pay": true }
```

or `AUTO_BOOK=1 AUTO_PAY=1`. On a matching slot the watcher spawns `book.mjs` and exits only on a confirmed code 0 with `pay: true`. Every other outcome blocks further booking attempts in that process and falls back to notifications, so one bad card cannot create a string of holds.

Before checkout starts, every party-size key represented by the alert is recorded as attempted and a pending notification is saved. Successful Discord delivery marks those keys as announced and clears the pending record. An unset webhook, a rejected alert, or an interrupted delivery leaves it pending, so a restart retries the warning without another checkout even when the slot has disappeared or reopens at another party size. Persisted alerts are delivered before any different fresh checkout; failed delivery blocks that checkout so a paid-success exit cannot strand them. A non-dry one-shot with a persisted alert but no webhook exits nonzero without another checkout. The record contains only the slot's public display fields and its public provider booking page; it never contains provider booking tokens, session-bound or review URLs, cookies, raw responses, secrets, or card data.

Checkout is blocked for a provider/shop/date/time/mode regardless of party size, so an attempted seating is never booked again even if another party size opens later. Announced keys block it too: one written before `attempted` existed cannot prove whether checkout ran. Blocking alone leaves the alert ordinary, with its provider hint and booking link. A warning is reserved for a seating whose checkout was attempted (yellow) and for any slot of a shop/date holding an `unknown` record (orange); either one gets its own alert, never a line in a list of fresh slots.

A paid attempt also writes an `unknown` record to `state.json` before its child starts. While that record exists, every slot for its provider/shop/date is ineligible for automatic checkout, including a different time after restart; other shops and dates remain eligible. Each process warns at startup even when no matching slot is visible, and an alert for an affected slot says that a reservation or payment may already exist.

Exit codes `0`, `3`, and `4` clear the record: the payment was confirmed, or was established not to have happened. Any other outcome leaves it in place: exit `1` or `2`, a signal, a crash, or a spawn error. Discord delivery never clears it.

`state.json` holds `version` (currently `1`), `seen` (announced), `attempted`, `unknown`, safe `pending` alert records, slot `observations` (each key's `available`/`missing`/`gone` status, when its absence began, and whether a reopening still awaits its alert), offer observation `values`, and `updatedAt`. A missing file is a fresh start. Current and legacy seen-only files migrate on the first save: every supported seen key seeds a bounded observation without inventing a delivery timestamp, including provider-qualified, bare, party-less, and epoch-less forms. A bare key is provider-agnostic only within the exact same shop ID; qualified keys keep provider and shop isolation. Malformed JSON, unsupported entries, or a version other than `1` stops the watcher before any check with a message naming the file: nothing in it is reset or rewritten while the ledger cannot be trusted. Current slot keys use `provider:shop|YYYY-MM-DD|seconds|party[|mode][|epoch]`; legacy keys may omit provider, party, mode, and epoch, with real dates and validated integer ranges and modes in every form. Repair or restore an invalid file, or move it away to start fresh; a typo made while recovering a record is caught the same way. Expired keys and records are dropped only once their date is past in every configured shop's local timezone. An unchanged current state is not rewritten, so `updatedAt` is the time of the last change.

**Manual recovery for an `unknown` record:** stop the watcher and verify the provider's reservations and the card/payment outcome. Once that attempt is resolved, edit `state.json` and remove only its corresponding object from the `unknown` array; leave `seen` and `attempted` intact, then restart. The exact attempted restaurant-time remains suppressed, while other times on that shop/date become eligible again. The richer booking ledger and recovery CLI are tracked in #7.

- A confirmed paid booking marks every represented key announced and exits 0.
- A hold-only code 0 suppresses the held seat and announces the other slots. The hold takes the seat for about five minutes.
- A failed or unconfirmed checkout (`1`, `2`, `3`, or `4`) still sends the slot alert with its booking link. Under a retained paid-unknown record it warns that a reservation or payment may already exist; otherwise it says checkout was not confirmed and availability is unknown.
- Every run except `--once --dry-run` takes a kernel-held state-file mutex before reading state or producing side effects, so a one-shot check cannot write `state.json` beside a running daemon; it exits with an `already running` error, including the holder's pid when the diagnostic file is available. On Linux the mutex is an abstract Unix socket derived from the canonical state-file path, with directory and state symlink chains resolved even when the final target does not exist yet. Atomic saves rename the resolved target and preserve the links. Every config filename that shares that state therefore serializes. The socket is released automatically on process death. `seatgoblin.pid` is informational only: a holder atomically replaces a stale file and removes it only if it still contains its own pid. Other platforms fail closed rather than using racy pid-file takeover.
- `SIGINT` or `SIGTERM` during a checkout ends the checkout child before the watcher exits. A child that ignores the signal is killed after five seconds, and a second signal skips the wait.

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
