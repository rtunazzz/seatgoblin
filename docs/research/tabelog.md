---
kind: research
title: "Tabelog availability and catalogue probe"
summary: "English vs Japanese date lists, the IP-throttled Japanese times, and what the catalogue pages guarantee."
probed: 2026-12-10
description: "Findings behind the Tabelog provider: English and Japanese calendars, the throttled Japanese vacancy path, and the catalogue pages."
permalink: /research/tabelog/
---

# Tabelog availability and catalogue probe

Findings behind the [Tabelog provider]({{ '/providers/tabelog/' | relative_url }}).

## English and Japanese calendars

Tabelog serves the date list on both the English (`/en/booking/…`) and the bare Japanese (`/booking/…`) path, anonymously. On one shop, 2 of 81 dates were bookable on the Japanese path while the English path showed none; four other shops matched exactly. The watcher therefore merges both lists.

The times call answers anonymously only on the English path. The bare Japanese path answers it with Cloudflare's "access concentrated" page, which is anti-bot throttling, not a login wall.

From a datacenter address the Japanese times call was refused every time. Ten random Japanese residential addresses passed six times without cookies and five times with a saved session. A session is not what opens it. When it did answer, the times matched the English call exactly: 11 of 11 on one date, and both empty on a date where the two calendars disagreed.

## Catalogue

Verified on 2026-12-10:

- **Suggestions are a short list.** Four keywords each answered 10 restaurants, up to 4 area rows and one cuisine row, with no cursor and no total.
- **A listing pages by link.** A keyword listing was captured on pages one and two: 20 cards each, counts "1 to 20" and "21 to 40 of 191", and a next-page link keeping the area, sort and keyword. A cuisine listing was captured on page one.
- **A listing states its filters.** The keyword shows as a link to the same listing without it, so a keyword Tabelog dropped can be detected.
- **The restaurant page names itself** in its canonical link and its JSON-LD.

Not verified, so not used: a whole-prefecture listing, cuisine and keyword together, station or budget filters, any sort but rating, Tabelog's zero-result page, the second page of a cuisine listing, and Tabelog's answer for a restaurant that does not exist.
