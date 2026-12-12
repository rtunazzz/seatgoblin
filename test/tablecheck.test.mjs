import test from "node:test";
import assert from "node:assert/strict";
import { fetchTimetable, openSlots } from "../src/tablecheck-client.mjs";
import { epochCandidates } from "../src/time.mjs";
import { against, json } from "./helpers/http.mjs";

const DATE = "2026-12-08";
const NOW = Date.parse(`${DATE}T00:00:00.000Z`);
const options = { timezone: "UTC", now: NOW };
const at = (time, date = DATE) => Date.parse(`${date}T${time}:00.000Z`) / 1000;
const slots = {
  [DATE]: {
    [at("11:00")]: { available: true, seconds: 39600, meal: "lunch" },
    [at("11:15")]: { available: false, seconds: 40500, meal: "lunch" },
    [at("11:30")]: { available: false, rr_available: true, seconds: 41400, meal: "lunch" },
    [at("20:15")]: { available: true, seconds: 72900, meal: "dinner" },
  },
};

test("openSlots returns only bookable slots, sorted by epoch", () => {
  assert.deepEqual(openSlots(slots, DATE, options), [
    { epoch: at("11:00"), seconds: 39600, meal: "lunch" },
    { epoch: at("20:15"), seconds: 72900, meal: "dinner" },
  ]);
});

test("openSlots returns [] for a missing date", () => {
  assert.deepEqual(openSlots(slots, "2026-12-09", options), []);
});

test("openSlots keeps empty and closed days but rejects a malformed day", () => {
  assert.deepEqual(openSlots({ [DATE]: {} }, DATE, options), []);
  assert.deepEqual(openSlots({ [DATE]: { 100: { available: false } } }, DATE, options), []);
  for (const day of [null, [], "closed", 0, true]) {
    assert.throws(() => openSlots({ [DATE]: day }, DATE, options), /unexpected timetable payload/);
  }
});

test("openSlots rejects every malformed entry before filtering positives", () => {
  const valid = { available: true, seconds: 39600 };
  const epoch = at("11:00");
  for (const slot of [null, [], {}, { available: "true" }, { available: 1 }, { available: null }]) {
    assert.throws(() => openSlots({ [DATE]: { 100: slot, [epoch]: valid } }, DATE, options), /unexpected timetable payload/, JSON.stringify(slot));
  }
  for (const day of [
    { "": valid },
    { "not-an-epoch": valid },
    { "100.5": valid },
    { "9007199254740992": valid },
    { [epoch]: { ...valid, seconds: "39600" } },
    { [epoch]: { ...valid, seconds: 39600.5 } },
    { [epoch]: { ...valid, seconds: -1 } },
    { [epoch]: { ...valid, seconds: 86400 } },
    { [epoch]: { ...valid, meal: false } },
    { [epoch]: { ...valid, meal: {} } },
  ]) {
    assert.throws(() => openSlots({ [DATE]: day }, DATE, options), /unexpected timetable payload/, JSON.stringify(day));
  }
  assert.deepEqual(openSlots({ [DATE]: { [epoch]: valid, 200: { available: false } } }, DATE, options), [{ epoch, seconds: 39600, meal: null }]);
});

test("openSlots rejects epoch zero, past epochs, and date or wall-clock mismatches", () => {
  const valid = { available: true, seconds: 39600 };
  for (const [epoch, slot, now] of [
    [0, { ...valid, seconds: 0 }, NOW],
    [at("11:00"), valid, at("11:00") * 1000],
    [at("11:00", "2026-12-09"), valid, NOW],
    [at("11:00"), { ...valid, seconds: 39601 }, NOW],
  ]) {
    assert.throws(() => openSlots({ [DATE]: { [epoch]: slot } }, DATE, { ...options, now }), /unexpected timetable payload/);
  }
});

test("openSlots preserves both DST fold instants for the same wall-clock slot", () => {
  const date = "2026-11-01";
  const timezone = "America/New_York";
  const candidates = epochCandidates(date, "01:30", timezone).map((ms) => ms / 1000);
  assert.equal(candidates.length, 2);
  const day = Object.fromEntries(candidates.map((epoch) => [epoch, { available: true, seconds: 5400 }]));
  assert.deepEqual(openSlots({ [date]: day }, date, { timezone, now: Date.parse("2026-11-01T00:00:00.000Z") }),
    candidates.map((epoch) => ({ epoch, seconds: 5400, meal: null })));
});

test("fetchTimetable requires a plain slots object and keeps a legitimate empty one", async () => {
  const request = () => fetchTimetable({ shop: "fake", locale: "en", date: "2026-12-09", partySize: 2 });
  for (const value of [null, [], "slots", 1, true]) {
    await against(() => json({ data: { slots: value } }), () => assert.rejects(request(), /unexpected timetable payload/));
  }
  const { result } = await against(() => json({ data: { slots: {} } }), request);
  assert.deepEqual(result, { status: "ok", slots: {} });
});
