---
layout: docs
title: Dashboard
description: "A read-only loopback page of what the watcher recorded: its status, checkout mode, slots, checkout claim and pending alerts."
permalink: /dashboard/
---

# Dashboard

`seatgoblin-cli dashboard --config config.json` serves one read-only page on `127.0.0.1` and prints its URL; [CLI]({{ '/cli/#dashboard' | relative_url }}) lists its flags. It shows what the watcher itself recorded and decides nothing: the watcher's status from the last lifecycle event in its log (started, checked, sleeping until the next check, failing, stopped, crashed), each shop's checkout mode from the last `start` or `sleep` event, the available slots in `state.json`, `claims/checkout.json` verbatim, the pending alerts in `claims/alerts/`, and recent alert and checkout events. It reads only those files, never `.env`, sessions or `booking.log`, and has no controls; the page refreshes every 30 seconds.
