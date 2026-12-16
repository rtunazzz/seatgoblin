---
layout: docs
title: Hosting friends
description: "One SeatGoblin process gives each friend a private invite link to a page where they manage their own alert-only watch list."
permalink: /hosting/
---

# Hosting friends

You run one process; each friend gets a private invite link. On their phone they pick restaurants by pasting a booking-page link, and [Nesnězeno]({{ '/providers/nesnezeno/' | relative_url }}) areas by address, distance and price, and choose where their alerts go. Nobody edits JSON, and nobody needs Bun.

Hosted mode only sends alerts. It never books, never signs in to a provider, never reads a saved session and never holds a card, whatever the process environment says.

## Commands

All four take `--dir <data>`, the data directory. From a clone, `seatgoblin-cli host` is `bun tools/cli.mjs host`.

| Command | Does |
|---|---|
| `seatgoblin-cli host serve --dir <data> --url <public URL>` | Serve the friends' pages and watch every list. |
| `seatgoblin-cli host invite --dir <data> --name <label> --url <public URL>` | Print a friend's invite link. It is shown once; only its SHA-256 is stored. Inviting a name that exists prints a new link and the old one stops working; their ntfy topic is replaced too, since whoever had the old link may know it, so they subscribe again to the new one their page shows. |
| `seatgoblin-cli host list --dir <data>` | Each friend's label, whether alerts go to ntfy or Discord, and how much they watch. Never a link, topic or webhook. |
| `seatgoblin-cli host revoke --dir <data> --name <label>` | Delete the friend and their watch list. Their link stops working at once. |

| `serve` flag | Meaning |
|---|---|
| `--url <url>` | The address friends open, as your proxy serves it, with no path, e.g. `https://alerts.example.com`. Required. |
| `--port <n>` | Port to listen on, 0–65535. Default `8788`; `0` picks a free one. |
| `--bind <addr>` | Address to listen on. Default `127.0.0.1`. |
| `--ntfy <url>` | The ntfy server friends' topics are created on. Default `https://ntfy.sh`. Must be https (http only on loopback). |

`serve` prints the address it listens on and logs to `<data>/host.log` (created `0600`). All friends' lists are checked together in one round, so friends asking a site the same thing share one request, and nearby [Nesnězeno areas]({{ '/providers/nesnezeno/#areas-checked-together' | relative_url }}) share their reads (each round's `poll` [log line]({{ '/running/#files-next-to-the-config' | relative_url }}) counts both); after each round it pauses 120 seconds, or a watched platform's own minimum when that is longer ([providers]({{ '/providers/' | relative_url }})). A long list on a slowly paced site such as Tabelog lengthens the round, and so everyone's time between checks. It checks around the clock: there is no `poll` window, burst or `stopAt` in hosted mode. One friend's failure never stops the round; a round that fails as a whole (an unreadable data directory) logs `runner-stopped` and exits non-zero. `SIGINT` and `SIGTERM` stop it cleanly.

Every friend's alerts are posted from your server. A public ntfy server such as ntfy.sh limits how often one address may publish ([ntfy's limits](https://docs.ntfy.sh/publish/#limitations)), so all your friends share your server's allowance; run your own ntfy server and pass it as `--ntfy` if that becomes tight.

## TLS and the proxy are yours

`serve` speaks plain HTTP on loopback. Put a reverse proxy with TLS in front of it and pass the public address as `--url`. The server answers only requests whose `Host` is `--url`'s host or a loopback address, and accepts a form only when its `Origin` is `--url`'s origin. With an `https` `--url` the session cookie is `Secure` and named `__Host-seatgoblin`, so no other subdomain can set it. Running it as a service is the same as the watcher's: see [Running it]({{ '/running/' | relative_url }}).

## What a friend can do

The page is one screen at a time, each its own address, and works with JavaScript off. Home lists everything the friend watches in plain sentences, each opening its own edit screen with "Stop watching"; a friend who watches nothing yet starts at the two choices, a restaurant table or discounted food nearby. Above each save button a sentence says what the filled-in form will alert on. The header says when their list was last checked: when the last round that got any answer for it finished, that some sites weren't checked when a request failed or a site was sitting out its Retry-After, "before your latest change" when they have edited it since, that the latest check of the list as it is now didn't go through, that there is nothing to check yet when none of the days they picked falls within how far ahead they look, and that nothing is checked while their alerts have nowhere to go. A round in which every site was sitting out its Retry-After checked nothing and changes nothing there.

- **Restaurants**, up to 10: paste the booking page's `https` link first; then the name (taken from the link unless it is only a number, which needs one), the party size, which weekdays, a time (any, lunch 11:00–15:00, dinner 17:00–22:00, or any earliest and latest time) and how far ahead (presets, or any number of days up to 60). The page takes links from every [provider]({{ '/providers/' | relative_url }}) whose page link alone names the restaurant, and lists them; any other is refused in plain words. A platform without a time zone of its own lets a friend pick one, else Japan time is used; the others don't offer the choice. An edit keeps the link; one this page no longer takes still opens, says so, and can be stopped.
- **Food offers**, up to 3 Nesnězeno areas: an address or area picked from suggestions (below), the browser's location, or typed coordinates (a decimal comma allowed); a distance (presets, or any up to 25 km); and a highest price (any, presets, or any whole number of crowns). The picked place's words are the area's name in alerts; coordinates become "Near 50.0755, 14.4378". Words changed after picking are looked up again, never saved with the old spot. With JavaScript, a whole pair of typed coordinates replaces the words with its own "Near …" name; words never picked beside typed coordinates (without JavaScript, or before the pair is whole) are refused rather than either being dropped.
- **Alerts**: after the first save with nowhere to send alerts, the page goes on to setting them up. Phone notifications use an ntfy topic the server creates for them (`seatgoblin-` and 24 random characters on the `--ntfy` server); the page shows the topic with a copy button, the server to use when it isn't ntfy.sh, a link to its web page that works on any phone or computer, an `ntfy://` link for the Android app, and on a wide screen a QR code that opens the web page on a phone. Or a Discord webhook they paste, shown back only by its last four characters. Switching back to ntfy keeps their topic. "Send a test alert" makes one quick post to their own channel, at most one every 15 seconds.

Editing changes only what the form shows: another target, a time zone or a filter the form does not show stays as it was. An edit is checked against the same rules and limits as an add, and cannot turn one watch into a duplicate of another. A watch is named by its place in the list and a hash of everything it holds, so a form opened before the watch changed or stopped, in another tab too, is said to be gone, and nothing is saved or stopped.

The page loads nothing from another site: its font, [Gabarito](https://github.com/naipefoundry/gabarito) (SIL Open Font License, `fonts/OFL.txt`), is served by the host itself.

### Address lookup

Typed addresses go to [Photon](https://photon.komoot.io/), a geocoder on [OpenStreetMap](https://www.openstreetmap.org/copyright) data, from your server, never from the friend's browser: the browser asks only `/places` on this host, signed in, and the request to Photon carries the typed words and nothing of the friend's (address, name, token, cookie). Only places in Czechia are kept, since Nesnězeno is Czech, and places that would look the same are dropped. Photon's public server is meant for occasional searches, so each lookup needs at least 3 characters, the browser waits for a pause in typing, and the server caps the words' length, answers from a cache of each friend's own recent lookups (500 across everyone, so no friend can tell what another typed), allows each friend 30 lookups and the whole server 60 Photon requests a minute, gives up after 5 seconds, follows no redirect and reads at most 256 KB. When Photon answers "too many requests", nobody's lookup asks it again for its `Retry-After`, at least a minute and at most 15. When the lookup is down or limited the page says so and offers the browser's location or typed coordinates. Without JavaScript the typed words post to a screen of matching places to pick from. What a friend types is never logged.

One friend's whole list may make at most 400 checks per cycle, a check being one date for one party size, and one per food-offer area. These limits are fixed, checked when a friend saves and again when the server loads the list, as are the [per-shop check budget and the concurrency limit]({{ '/configuration/#date-targets' | relative_url }}). A friend with nowhere to send alerts is not checked at all. A friend hears from SeatGoblin unprompted only about their own tables and offers and about their own failures: "Check failed", "Shop checks failing" and its recovery. There is no "Watcher started" post.

## What a friend cannot do

- Book, pay, sign in, or set anything the page does not show. The server writes every config itself and refuses one that names `booking` or any key the page does not write; each friend's watcher runs with an empty environment, so `AUTO_BOOK`, `AUTO_PAY` and the card never reach it; and its shops reach the providers without a config directory, so no session is read.
- Send alerts anywhere but their own ntfy topic on the `--ntfy` server or a `https://discord.com/api/webhooks/…` (or `discordapp.com`) address. Anything else is refused when they save it, a stored address that no longer matches is no target at all, and a post never follows a redirect. The server never posts to an address a friend made up.
- See or change another friend's data. A friend is whoever their session cookie's token names; no request names a user.

## Access

The invite link is `<url>/i/<token>`, 32 random bytes. Opening it sets an `HttpOnly`, `SameSite=Strict` cookie holding the token and moves on to the page; the link keeps working, so it is how a friend gets back in from another browser. A browser already signed in as another friend is asked first and changes only when they press the button. Opened from another site (a chat app's web view, a link on a web page), the link sets nothing and reopens itself from this server, so the browser's own cookie comes along and the same rule applies. A browser that sends no `Sec-Fetch-Site` header (an older one, some in-app views) is signed in without being asked, so it is not locked out, and so a link from another site can sign it in as someone else. Browsers send that header only to https (and loopback) addresses, so on a plain-http `--url` the reopening never happens: one more reason to put TLS in front. Every change is a form post that must carry the page's anti-forgery value and come from `--url`'s origin. An unknown or revoked token answers exactly as any unknown path does: `404`; a browser whose own sign-in stopped working is told to open its invite link again.

## The data directory

```
<data>/
  host.log            one JSON line per event, each friend's under their id (0600)
  users/<id>/
    user.json         label, token hash, ntfy topic or Discord webhook (0600)
    config.json       the watch list, written only by the server
    state.json        what was alerted, as for any config
```

Keep the data directory outside the checkout, e.g. `/var/lib/seatgoblin`, so nothing in it can be committed. Each `users/<id>/` is an ordinary config directory, read again and checked against the hosted rules at every change. Treat `user.json` like `.env`: the topic or webhook in it is what lets anyone post to, or read, that friend's alerts. The log never names a topic, a webhook, a token or a cookie.
