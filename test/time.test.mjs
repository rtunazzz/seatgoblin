import test from "node:test";
import assert from "node:assert/strict";
import { epochAt, epochCandidates, localParts, fmtClock, addDays } from "../src/time.mjs";

for (const tz of ["Asia/Tokyo", "Pacific/Kiritimati", "America/Los_Angeles", "Europe/London"]) {
  test(`epochAt round-trips 08:00 in ${tz}`, () => {
    const ms = epochAt("2026-12-08", "08:00", tz);
    const p = localParts(ms, tz);
    assert.equal(p.date, "2026-12-08");
    assert.equal(p.hour, 8);
    assert.equal(p.minute, 0);
  });
}

test("addDays + epochAt survives a DST fall-back", () => {
  const next = addDays("2026-10-31", 1); // US fall-back is 2026-11-01
  const ms = epochAt(next, "08:00", "America/New_York");
  const p = localParts(ms, "America/New_York");
  assert.equal(p.date, "2026-11-01");
  assert.equal(p.hour, 8);
});

test("epochCandidates retains both fold instants and rejects a spring gap", () => {
  assert.deepEqual(epochCandidates("2026-11-01", "01:30", "America/New_York"), [
    Date.parse("2026-11-01T05:30:00.000Z"),
    Date.parse("2026-11-01T06:30:00.000Z"),
  ]);
  assert.deepEqual(epochCandidates("2026-03-08", "02:30", "America/New_York"), []);
  assert.deepEqual(epochCandidates("2026-03-08", "03:30", "America/New_York"), [Date.parse("2026-03-08T07:30:00.000Z")]);
});

test("fmtClock formats seconds after midnight", () => {
  assert.equal(fmtClock(0), "00:00");
  assert.equal(fmtClock(39600), "11:00");
  assert.equal(fmtClock(73800), "20:30");
});
