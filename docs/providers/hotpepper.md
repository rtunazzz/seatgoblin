---
layout: default
title: "Hot Pepper Gourmet Monitor: Course Seat Availability"
description: "A Hot Pepper Gourmet monitor that checks course seats per date, time, and party size and sends Discord alerts — course ids, arrival times, and why booking stays manual."
permalink: /providers/hotpepper/
---

# Hot Pepper Gourmet

Hot Pepper checks seats for one course, date, **time**, and party size at a time, from the course calendar widget (`/CSP/imrCourseCalendar/ajaxCourseFullDateStock`). A shop therefore needs a `course` id and the arrival `times` you would take; the watcher makes one request per time per cycle and reports the seat types that came back.

Pick the course from the shop's course page (`/str<shop>/course/`). Times outside a target's `after`/`before` window are not requested at all.

## Limits

- A shop with no published course, or a time you did not list, cannot be watched.
- The reserve link needs a signed-in Recruit ID, so booking is not automated yet: the alert links to the page.
- Do not script the signup. Hot Pepper scores registration by IP, phone number, and email domain; several attempts from one host, or one phone reused across accounts, get the account blocked from booking even after it exists. Create the account in a browser and hand SeatGoblin the session.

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

Set it up with the [README](https://github.com/rtunazzz/seatgoblin#readme); see the [other platforms]({{ site.baseurl }}/providers/) or the [monitor overview]({{ site.baseurl }}/) for the alert flow.
