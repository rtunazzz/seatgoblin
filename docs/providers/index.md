---
layout: docs
title: Providers
description: "The booking platforms SeatGoblin watches, and which of them it can book on."
permalink: /providers/
---

# Providers

Each shop in the config watches one platform. Paste a booking-page URL and SeatGoblin picks the provider from it.

{% assign providers = site.pages | where: "kind", "provider" | sort: "label" %}
## Monitor and checkout

<ul class="entries">
{% for p in providers %}{% if p.checkout %}<li><a href="{{ p.url | relative_url }}">{{ p.label }}</a><p>{{ p.summary }}</p></li>
{% endif %}{% endfor %}
</ul>

## Monitor only

You get the alert and book on the site yourself.

<ul class="entries">
{% for p in providers %}{% unless p.checkout %}<li><a href="{{ p.url | relative_url }}">{{ p.label }}</a><p>{{ p.summary }}</p></li>
{% endunless %}{% endfor %}
</ul>
