import test from "node:test";
import assert from "node:assert/strict";
import { fetchTimetable, openSlots } from "../src/tablecheck-client.mjs";
import { against, json } from "./helpers/http.mjs";

const slots = {
  "2026-12-08": {
    100: { available: true, seconds: 39600, meal: "lunch" },
    200: { available: false, seconds: 40500, meal: "lunch" },
    300: { available: false, rr_available: true, seconds: 41400, meal: "lunch" },
    400: { available: true, seconds: 72900, meal: "dinner" },
  },
};

test("openSlots returns only bookable slots, sorted by epoch", () => {
  assert.deepEqual(openSlots(slots, "2026-12-08"), [
    { epoch: 100, seconds: 39600, meal: "lunch" },
    { epoch: 400, seconds: 72900, meal: "dinner" },
  ]);
});

test("openSlots returns [] for a missing date", () => {
  assert.deepEqual(openSlots(slots, "2026-12-09"), []);
});

test("openSlots keeps empty and closed days but rejects a malformed day", () => {
  assert.deepEqual(openSlots({ "2026-12-09": {} }, "2026-12-09"), []);
  assert.deepEqual(openSlots({ "2026-12-09": { 100: { available: false } } }, "2026-12-09"), []);
  for (const day of [null, [], "closed", 0, true]) {
    assert.throws(() => openSlots({ "2026-12-09": day }, "2026-12-09"), /unexpected timetable payload/);
  }
});

test("openSlots rejects every malformed entry before filtering positives", () => {
  const valid = { available: true, seconds: 39600 };
  for (const slot of [null, [], {}, { available: "true" }, { available: 1 }, { available: null }]) {
    assert.throws(() => openSlots({ "2026-12-09": { 100: slot, 200: valid } }, "2026-12-09"), /unexpected timetable payload/, JSON.stringify(slot));
  }
  for (const day of [
    { "": valid },
    { "not-an-epoch": valid },
    { "100.5": valid },
    { "9007199254740992": valid },
    { 100: { ...valid, seconds: "39600" } },
    { 100: { ...valid, seconds: 39600.5 } },
    { 100: { ...valid, seconds: -1 } },
    { 100: { ...valid, seconds: 86400 } },
    { 100: { ...valid, meal: false } },
    { 100: { ...valid, meal: {} } },
  ]) {
    assert.throws(() => openSlots({ "2026-12-09": day }, "2026-12-09"), /unexpected timetable payload/, JSON.stringify(day));
  }
  assert.deepEqual(openSlots({ "2026-12-09": { 100: valid, 200: { available: false } } }, "2026-12-09"), [{ epoch: 100, seconds: 39600, meal: null }]);
});

test("fetchTimetable requires a plain slots object and keeps a legitimate empty one", async () => {
  const request = () => fetchTimetable({ shop: "fake", locale: "en", date: "2026-12-09", partySize: 2 });
  for (const value of [null, [], "slots", 1, true]) {
    await against(() => json({ data: { slots: value } }), () => assert.rejects(request(), /unexpected timetable payload/));
  }
  const { result } = await against(() => json({ data: { slots: {} } }), request);
  assert.deepEqual(result, { status: "ok", slots: {} });
});
