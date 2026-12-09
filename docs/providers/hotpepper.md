---
layout: default
title: "Hot Pepper provider"
description: "How SeatGoblin checks Hot Pepper Gourmet seats from the course calendar widget, and why a shop needs a course id and explicit arrival times."
permalink: /providers/hotpepper/
---

# Hot Pepper Gourmet

Hot Pepper checks seats for one course, date, **time**, and party size at a time, from the course calendar widget (`/CSP/imrCourseCalendar/ajaxCourseFullDateStock`). A shop therefore needs a `course` id and the arrival `times` you would take; the watcher makes one request per time per cycle and reports the seat types that came back.

Pick the course from the shop's course page (`/str<shop>/course/`). Times outside a target's `after`/`before` window are not requested at all.

## Limits

- A shop with no published course, or a time you did not list, cannot be watched.
- The reserve link needs a signed-in Recruit ID, so booking is not automated yet: the alert links to the page.

## Config

```json
{
  "provider": "hotpepper",
  "shop": "J001266228",
  "course": "d04",
  "times": ["18:00", "19:00"],
  "partySize": 2
}
```