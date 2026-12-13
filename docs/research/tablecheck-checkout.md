---
kind: research
title: "TableCheck checkout probe"
summary: "Holds, the session-bound review page, and reproducing GMO's card tokenizer over plain HTTP."
probed: 2026-12-07
description: "What was verified about TableCheck's classic checkout: holds, the review page, the GMO payment gateway, and its token SDK."
permalink: /research/tablecheck-checkout/
---

# TableCheck checkout probe

Notes from building the [TableCheck]({{ '/providers/tablecheck/' | relative_url }}) checkout against one live restaurant with prepaid courses on the GMO gateway. They are shop- and gateway-dependent: behaviour to retest, not a contract.

## What was verified

| Step | Result |
|---|---|
| `GET /shops/<shop>/reserve` | Form, course list, and required questions. |
| `GET /shops/<shop>/menu_items` | JSON of the courses available for the date and party size. |
| `POST /shops/<shop>/reserve/create` | 302 to `/reserve/review`; a hold starts. |
| Hold | The review page showed `Time Remaining to Confirm: 5:00`. |
| Review URL | Session-bound: a clean browser is redirected to `/reserve`. |
| `GET /payment_gateways_v2?brand=visa` | `{ gateway: "gmo", encryption_public_key, is_3ds: true }`. |
| GMO token | `resultCode: "000"` for a test card number. |
| `PUT /reserve/review` | 303 back to review with "Failed to create Payment" for the test card. No booking, no charge. |
| 3-D Secure | Not exercised end to end. |

Every course at that shop was `prepay_required`; there was no free or pay-at-venue path.

## No "hold and send me the link"

The review page belongs to the session that created the hold. Opened on a phone, its URL lands back on the reserve page. A Discord link cannot finish a payment, so paying has to happen in the same session. Only an account with a saved card could make a hold reachable from another device, and that is not implemented.

## GMO tokenization

The browser SDK at `https://static.mul-pay.jp/ext/js/token.js` uses no secret. `src/gmo.mjs` reproduces it with `node:crypto`:

1. Build `cardno|expire|securitycode|holdername|tokennumber`.
2. Encrypt with AES-128-CBC, key from `PBKDF2("SecretPassphrase", salt, 100 iterations, SHA-1)`, with a random 16-byte IV and salt.
3. RSA-PKCS1 encrypt `iv=<hex>&salt=<hex>` with the public key embedded in `token.js`.
4. `seal = SHA1(publicKey|rsaKey|encrypted|callback)`.

A request captured from the live shop is a unit test (`test/gmo.test.mjs`); the seal matches byte for byte.
