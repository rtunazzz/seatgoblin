---
kind: research
title: "Pocket Concierge catalogue probe"
summary: "How the anonymous GraphQL catalogue pages, fails, and names courses per locale."
probed: 2026-12-10
description: "What was verified about Pocket Concierge's anonymous catalogue queries: paging, not-found errors, locale-bound course ids and unpublished venues."
permalink: /research/pocketconcierge-catalogue/
---

# Pocket Concierge catalogue probe

The [Pocket Concierge]({{ '/providers/pocketconcierge/' | relative_url }}) `ops` handlers rest on these observations, made with guest headers only (`x-auth-origin: GUEST_ORIGIN`; no cookie, CSRF token or credential).

## Verified

- **Paging follows the requested page.** One request returns one page. Continuation uses the page asked for and `metadata.totalPages`; `metadata.currentPage` is neither requested nor trusted. A page past the end returns an empty collection with the totals intact.
- **An unknown venue is an error, not a null.** `venue(id:)` answers a GraphQL error with code `NOT_FOUND_ERROR`. Any other GraphQL error, a block, or a non-JSON body is a failure.
- **Course ids depend on the locale.** The same course has different ids under `accept-language: ja` and `en`. The watcher and checkout ask in Japanese, so catalogue reads do too.
- **Area and cuisine ids are the same in every locale**; only their names change.
- **An unpublished venue has no public page.** `isPublished: false` venues are addressed by a 64-character `limitedScopeUrlHash`, which `venue(id:)` also accepts. `/restaurants/<hash>` returns 404.

## Not verified, so not used

- `orderBy`, `venueTypes`, `ids`, `seatingTypes`, `serviceTypes`, and whether `keyword` matches substrings or tokens.
- Whether an unpublished venue has public availability. Availability reads do not check `isPublished`.
- A schema document. The course field rules follow a captured venue fixture, where `costPerGuest` is `null`.
