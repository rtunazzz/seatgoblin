---
layout: default
kind: post
date: 2026-12-10
title: "When Booked-Out Tables Reappear: Release Windows and Cancellation Cutoffs"
description: "Tables do not vanish forever — they are released on a schedule and returned just before cancellation fees start. What that means for when to watch, and how each platform differs."
permalink: /blog/when-booked-out-tables-reappear/
---

A restaurant that has been "fully booked" for a month is rarely full. It is a queue of release dates and cancellations, and once you know when those happen, the calendar stops looking random.

A table comes back on a schedule, and the schedule differs across TableCheck, Tabelog, Pocket Concierge, Hot Pepper, and Resy.

## Nothing tells you

There is no "cancelled" event and no webhook. On TableCheck, a cancellation is just one slot's `available` flag flipping from `false` to `true` in the timetable the booking page reads:

```json
"1796695200": { "available": true, "seconds": 39600, "meal": "lunch" }
```

The only way to see it is to ask again. Refreshing the booking page works, but it is slow, covers one date and one party size, and tells you nothing while you are not looking. Asking the timetable directly is cheap: one request answers a whole day for one party size, so one process can watch many dates and restaurants.

## Tables are released on a clock

Most restaurants open their calendar a fixed number of days ahead, at a fixed time of day. TableCheck shops commonly run a rolling window; Tabelog publishes roughly 82 days; Hot Pepper around two months. When the date you want enters that window, the entire day's tables appear at once.

**A date that looks empty may not exist yet.** Before you conclude a restaurant is sold out, check whether its calendar has reached that date at all.

## The second wave: cancellations before the fee

Nearly every restaurant with a deposit has a cancellation schedule, usually something like:

- free until 7 days before
- 50% from 7 days
- 100% from 1 day, or on the day

Those deadlines also shape guest behaviour. People who are going to cancel tend to do it *just before* the first fee applies, so free tables cluster around that deadline rather than the night before the reservation.

If the policy says free until 7 days out, watch the 7-day mark. If it says 3 business days, watch midweek three days before. The policy text is on the booking page, and SeatGoblin prints it in the confirmation alert so you can plan around it.

## Holds make seats flicker

When someone starts a checkout, the platform usually reserves the table for a few minutes. TableCheck holds for about five. During that window the slot is invisible to everyone else; if the payment fails or is abandoned, it returns.

A table can appear in one check and be gone in the next without anyone having booked it, which is what makes a watcher that polls every couple of minutes worth more than manual refreshing.

## Secret seats

Pocket Concierge has a second inventory: seats held back from the public list, typically released close to the date. A restaurant can look full for weeks and then have a 19:30 appear out of nowhere. SeatGoblin checks that list when a prepared booking no longer finds the seat publicly, rather than assuming it is gone.

## Waitlists are not seats

Several platforms separate "instant confirmation" from "waitlist" or "request". Pocket Concierge and Resy both do, and they are different outcomes: one is a table, the other is a form the restaurant may ignore. Treat a waitlist alert as a hint to call, not as a booking.

## Per-platform notes

- **[TableCheck]({{ site.baseurl }}/providers/tablecheck/)** — rolling windows per shop; holds are real and short; cancellations return instantly.
- **[Tabelog]({{ site.baseurl }}/providers/tabelog/)** — ~82-day window, released at a fixed time per restaurant; the watcher merges the English and Japanese date lists and reads times from the English path, which Tabelog serves anonymously.
- **[Pocket Concierge]({{ site.baseurl }}/providers/pocketconcierge/)** — course-based inventory with explicit fees; supports both meal and price filters.
- **[Hot Pepper]({{ site.baseurl }}/providers/hotpepper/)** — per course and per arrival time; a fully booked shop can still have seats on another course.
- **[Resy]({{ site.baseurl }}/providers/resy/)** — live cancellations; in Tokyo it is TableCheck inventory, so watch it on TableCheck instead.

## The race you cannot win

A table can go between the alert and your tap. The data says what is open now, not what will be open when you arrive. That is why an alert should carry a direct link, and why checkout, if you turn it on, has to run at once rather than after you read the message.

## When to watch

Set your watch window around the release time and the fee deadline, not around the date itself. Then leave it running — the alert is the cheap part, and the table is what you were after.

[Set up the watcher]({{ site.baseurl }}/blog/set-up-a-restaurant-availability-bot/) if you have not already, or read how the [checkout]({{ site.baseurl }}/auto-checkout/) works when you are ready to let it book.