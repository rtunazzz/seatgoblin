---
title: Research
description: "Probe notes on booking-platform APIs: what was tested, what answered, and what is still unknown."
permalink: /research/
---

# Research

Probe notes from adding providers: the requests tried, what answered, and what is still unknown. Each is dated; platforms change. For how SeatGoblin uses a platform today, see its [provider page]({{ '/providers/' | relative_url }}).

{% assign notes = site.pages | where: "kind", "research" | sort: "title" %}
<ul class="entries">
{% for n in notes %}<li><a href="{{ n.url | relative_url }}">{{ n.title }}</a><p>{{ n.summary }} <span class="muted">Probed {{ n.probed | date: '%-d %b %Y' }}.</span></p></li>
{% endfor %}
</ul>
