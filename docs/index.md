---
title: "SeatGoblin: restaurant availability monitor"
permalink: /
---

<div class="hero">
  <img src="{{ '/assets/icon.svg' | relative_url }}" alt="">
  <h1>SeatGoblin</h1>
  <p>Get an alert the moment a booked-out restaurant has a table.</p>
  <div class="buttons">
    <a class="button" href="{{ '/start/' | relative_url }}">Get started</a>
    <a class="button secondary" href="https://github.com/rtunazzz/seatgoblin">GitHub</a>
  </div>
</div>

SeatGoblin polls the same availability a restaurant's booking page reads. Tell it the restaurants, dates, times and party sizes you want. When a matching table opens, it posts to Discord, Telegram or ntfy with a link to book. It remembers what it already sent, so a restart does not ping you twice.

On some platforms it can also book the table for you: [auto-checkout]({{ '/auto-checkout/' | relative_url }}). Or run one for your friends: each gets an invite link to a page where they pick their own restaurants and alerts, no setup on their side ([hosting friends]({{ '/hosting/' | relative_url }})).

It runs on [Bun](https://bun.sh) with no dependencies. One process watches any mix of [providers]({{ '/providers/' | relative_url }}).

New here? Read [how the watcher got its first seat]({{ '/blog/how-i-built-a-tablecheck-monitor/' | relative_url }}), or go straight to [Getting started]({{ '/start/' | relative_url }}).
