---
title: Blog
description: "Notes on catching tables at booked-out restaurants: how availability behaves, and how the watcher was built."
permalink: /blog/
---

# Blog

{% assign posts = site.pages | where: "kind", "post" | sort: "date" | reverse %}
<ul class="entries">
{% for post in posts %}<li><a href="{{ post.url | relative_url }}">{{ post.title }}</a><p><time datetime="{{ post.date | date: '%Y-%m-%d' }}">{{ post.date | date: '%-d %B %Y' }}</time> · {{ post.description }}</p></li>
{% endfor %}
</ul>
