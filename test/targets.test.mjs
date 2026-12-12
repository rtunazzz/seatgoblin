import test from "node:test";
import assert from "node:assert/strict";
import { daysBetween, weekdayOf, isRolling, expandTargets, MAX_TARGET_DATES } from "../src/targets.mjs";
import { isCalendarDate, localParts } from "../src/time.mjs";

const dates = (selectors, today) => expandTargets(selectors, today).map((t) => t.date);

function frozen(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(frozen);
    Object.freeze(value);
  }
  return value;
}

test("a calendar date has to exist, leap years included", () => {
  for (const good of ["2026-12-08", "2024-02-29", "2000-02-29", "2026-04-30", "2027-01-01"]) {
    assert.equal(isCalendarDate(good), true, good);
  }
  for (const bad of ["2026-02-29", "1900-02-29", "2026-04-31", "2026-00-10", "2026-13-01", "2026-12-8", "20261208", "", null, 20261208]) {
    assert.equal(isCalendarDate(bad), false, String(bad));
  }
});

test("daysBetween counts calendar days in either direction", () => {
  assert.equal(daysBetween("2026-12-08", "2026-12-08"), 0);
  assert.equal(daysBetween("2026-12-31", "2027-01-01"), 1);
  assert.equal(daysBetween("2027-03-01", "2027-02-27"), -2);
  assert.equal(daysBetween("2028-02-28", "2028-03-01"), 2);
});

test("weekdayOf names the day of the week", () => {
  assert.equal(weekdayOf("2026-12-10"), "thu"); // a Thursday
  assert.equal(weekdayOf("2026-12-13"), "sun");
  assert.equal(weekdayOf("2026-12-14"), "mon");
});

test("an exact date expands to itself with its window", () => {
  assert.deepEqual(expandTargets([{ date: "2026-12-20", after: "18:00", before: "21:00" }], "2026-12-10"), [
    { date: "2026-12-20", after: "18:00", before: "21:00" },
  ]);
  assert.deepEqual(expandTargets([{ date: "2026-12-20" }], "2026-12-20"), [{ date: "2026-12-20" }]);
  assert.deepEqual(expandTargets([{ date: "2026-12-19" }], "2026-12-20"), []);
});

test("a range is inclusive at both ends and drops what has passed", () => {
  const range = [{ from: "2026-12-08", to: "2026-12-12" }];
  assert.deepEqual(dates(range, "2026-12-01"), ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12"]);
  assert.deepEqual(dates(range, "2026-12-10"), ["2026-12-10", "2026-12-11", "2026-12-12"]);
  assert.deepEqual(dates(range, "2026-12-12"), ["2026-12-12"]);
  assert.deepEqual(dates(range, "2026-12-13"), []);
});

test("a rolling window is today through N-1 days on, ending when passed is impossible", () => {
  assert.deepEqual(dates([{ days: 1 }], "2026-12-10"), ["2026-12-10"]);
  assert.deepEqual(dates([{ days: 3 }], "2026-12-10"), ["2026-12-10", "2026-12-11", "2026-12-12"]);
  assert.equal(dates([{ days: MAX_TARGET_DATES }], "2026-12-10").length, 366);
});

test("expansion crosses month, year and leap-day boundaries by calendar date", () => {
  assert.deepEqual(dates([{ from: "2026-12-30", to: "2027-01-02" }], "2026-01-01"), [
    "2026-12-30",
    "2026-12-31",
    "2027-01-01",
    "2027-01-02",
  ]);
  assert.deepEqual(dates([{ days: 3 }], "2026-12-31"), ["2026-12-31", "2027-01-01", "2027-01-02"]);
  assert.deepEqual(dates([{ days: 3 }], "2028-02-28"), ["2028-02-28", "2028-02-29", "2028-03-01"]);
  assert.deepEqual(dates([{ days: 3 }], "2027-02-28"), ["2027-02-28", "2027-03-01", "2027-03-02"]);
});

test("a weekday filter keeps the named days of a range or a rolling window", () => {
  // 2026-12-10 is a Thursday, so the next Friday and Saturday fall inside.
  assert.deepEqual(dates([{ days: 3, weekdays: ["fri", "sat"] }], "2026-12-10"), ["2026-12-11", "2026-12-12"]);
  assert.deepEqual(dates([{ days: 3, weekdays: ["sun"] }], "2026-12-10"), []);
  assert.deepEqual(dates([{ from: "2026-12-07", to: "2026-12-13", weekdays: ["sat", "sun"] }], "2026-12-01"), [
    "2026-12-12",
    "2026-12-13",
  ]);
});

test("the first selector to match a date supplies its window", () => {
  const selectors = [
    { date: "2026-12-24", before: "16:00" },
    { from: "2026-12-20", to: "2026-12-26", after: "17:00" },
    { days: 30 },
  ];
  const targets = expandTargets(selectors, "2026-12-20");
  assert.equal(targets.length, 30);
  assert.deepEqual(targets[0], { date: "2026-12-20", after: "17:00" });
  assert.deepEqual(targets[4], { date: "2026-12-24", before: "16:00" });
  assert.deepEqual(targets[6], { date: "2026-12-26", after: "17:00" });
  assert.deepEqual(targets[7], { date: "2026-12-27" });
  assert.deepEqual(targets[29], { date: "2027-01-18" });
});

test("a weekday rule yields to an exact date it covers, but not to a later one", () => {
  const targets = expandTargets(
    [{ from: "2026-12-07", to: "2026-12-13", weekdays: ["sat"] }, { date: "2026-12-12", after: "12:00" }],
    "2026-12-10",
  );
  assert.deepEqual(targets, [{ date: "2026-12-12" }]);
});

test("targets come out sorted and unique whatever the selector order", () => {
  assert.deepEqual(
    dates(
      [
        { date: "2026-01-05" },
        { from: "2026-01-03", to: "2026-01-06" },
        { date: "2026-01-03" },
      ],
      "2026-01-01",
    ),
    ["2026-01-03", "2026-01-04", "2026-01-05", "2026-01-06"],
  );
});

test("expansion leaves the selectors alone and hands out fresh targets", () => {
  const selectors = frozen([
    { date: "2026-12-11", after: "18:00" },
    { days: 2, weekdays: ["fri"], before: "21:00" },
  ]);
  const copy = JSON.parse(JSON.stringify(selectors));
  const first = expandTargets(selectors, "2026-12-10");
  assert.deepEqual(selectors, copy);
  const second = expandTargets(selectors, "2026-12-10");
  assert.deepEqual(first, second);
  assert.notEqual(first[0], second[0]);
  first[0].date = "2000-01-01";
  assert.deepEqual(selectors, copy);
});

test("the rolling window follows the shop's local date, not the watcher's clock", () => {
  // 15:30 UTC is already Saturday in Tokyo and still Friday in Los Angeles.
  const now = Date.parse("2026-12-11T15:30:00Z");
  const tokyo = localParts(now, "Asia/Tokyo").date;
  const losAngeles = localParts(now, "America/Los_Angeles").date;
  assert.equal(tokyo, "2026-12-12");
  assert.equal(losAngeles, "2026-12-11");
  assert.deepEqual(dates([{ days: 2 }], tokyo), ["2026-12-12", "2026-12-13"]);
  assert.deepEqual(dates([{ days: 2 }], losAngeles), ["2026-12-11", "2026-12-12"]);

  // The same instants one second on either side of Tokyo's midnight.
  assert.equal(localParts(Date.parse("2026-12-11T14:59:59Z"), "Asia/Tokyo").date, "2026-12-11");
  assert.equal(localParts(Date.parse("2026-12-11T15:00:00Z"), "Asia/Tokyo").date, "2026-12-12");
});

test("a daylight-saving change does not add or drop a day from the window", () => {
  // New York springs forward on 2026-03-08 (a 23-hour day) and falls back on 2026-11-01.
  const tz = "America/New_York";
  const rolling = [{ days: 2 }];

  const beforeMidnight = localParts(Date.parse("2026-03-08T04:59:59Z"), tz).date;
  const atMidnight = localParts(Date.parse("2026-03-08T05:00:00Z"), tz).date;
  assert.equal(beforeMidnight, "2026-03-07");
  assert.equal(atMidnight, "2026-03-08");
  assert.deepEqual(dates(rolling, beforeMidnight), ["2026-03-07", "2026-03-08"]);
  // 03:30 on the short day: two calendar days later is the 9th, not the 10th.
  assert.deepEqual(dates(rolling, localParts(Date.parse("2026-03-08T07:30:00Z"), tz).date), ["2026-03-08", "2026-03-09"]);

  // The 01:30 that occurs twice on the fall-back day is the same date both times.
  const firstHalf = localParts(Date.parse("2026-11-01T05:30:00Z"), tz);
  const secondHalf = localParts(Date.parse("2026-11-01T06:30:00Z"), tz);
  assert.equal(firstHalf.date, "2026-11-01");
  assert.equal(firstHalf.hour, 1);
  assert.equal(secondHalf.date, "2026-11-01");
  assert.equal(secondHalf.hour, 1);
  assert.deepEqual(dates(rolling, secondHalf.date), ["2026-11-01", "2026-11-02"]);
  assert.equal(localParts(Date.parse("2026-11-02T04:59:59Z"), tz).date, "2026-11-01");
  assert.equal(localParts(Date.parse("2026-11-02T05:00:00Z"), tz).date, "2026-11-02");
});

test("only a rolling selector keeps a shop with no date today alive", () => {
  const rolling = { targets: [{ days: 7, weekdays: ["sun"] }] };
  const finite = { targets: [{ from: "2026-01-01", to: "2026-01-02", weekdays: ["sun"] }] };
  const exact = { targets: [{ date: "2026-01-01" }] };
  assert.equal(isRolling(rolling), true);
  assert.equal(isRolling(finite), false);
  assert.equal(isRolling(exact), false);
  // 2026-01-01 is a Thursday: nothing today for either, but only the rolling
  // one reaches the next Sunday.
  assert.deepEqual(dates(rolling.targets, "2026-01-01"), ["2026-01-04"]);
  assert.deepEqual(dates(finite.targets, "2026-01-01"), []);
  assert.deepEqual(dates(finite.targets, "2026-01-05"), []);
});
