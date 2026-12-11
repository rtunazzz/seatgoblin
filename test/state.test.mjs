import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { earliestShopDate, openState } from "../src/state.mjs";

function stateFile(seen, values) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, JSON.stringify({ seen, ...(values ? { values } : {}) }));
  return { file, dir };
}

test("a missing state file is fresh, but malformed JSON is fatal and preserved", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  assert.deepEqual([...openState(file).seen], []);

  const broken = '{"seen":["shop|2026-12-20|39600|1"],"unknown":[';
  fs.writeFileSync(file, broken);
  assert.throws(() => openState(file), /invalid JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), broken);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("state rejects invalid schemas and entries instead of dropping safety records", () => {
  const validUnknown = {
    provider: "resy",
    shop: "123",
    date: "2026-12-20",
    seconds: 68400,
    mode: "instant",
    epoch: 1,
    party: 2,
    timezone: "America/New_York",
    createdAt: "2026-12-10T00:00:00.000Z",
  };
  const invalid = [
    null,
    [],
    { seen: {} },
    { attempted: {} },
    { unknown: {} },
    { pending: {} },
    { pending: [{}] },
    { seen: ["ok", 1] },
    { attempted: [{}] },
    { unknown: [null] },
    { unknown: [[]] },
    { seen: ["shop|2026-02-29|39600|1"] },
    { attempted: ["shop|2026-12-20"] },
    { seen: ["shop|2026-12-20|39600|1|instant|extra"] },
    { unknown: [{ ...validUnknown, shop: 123 }] },
    { unknown: [{ ...validUnknown, provider: "unknown-provider" }] },
    { unknown: [{ ...validUnknown, date: "2026-02-29" }] },
    { unknown: [{ ...validUnknown, seconds: "68400" }] },
    { unknown: [{ ...validUnknown, seconds: 86400 }] },
    { unknown: [{ ...validUnknown, epoch: 1.5 }] },
    { unknown: [{ ...validUnknown, party: 0 }] },
    { unknown: [{ ...validUnknown, mode: {} }] },
    { unknown: [{ ...validUnknown, mode: "pending" }] },
    { unknown: [{ ...validUnknown, createdAt: "not-a-date" }] },
    { unknown: [{ ...validUnknown, timezone: "not/a-zone" }] },
    { unknown: [{ ...validUnknown, extra: true }] },
    { updatedAt: null },
    { values: null },
    { values: [] },
    { values: { baseline: true } },
    { values: { "area|baseline": 1 } },
    { values: { "area|channels": "3" } },
    { values: { "area|channels": [3] } },
    { values: { "area|2026-12-20|offer": "3" } },
    { values: { "area|2026-12-20|offer": -1 } },
    { values: { "area|2026-12-20|offer": 1.5 } },
  ];
  for (const raw of invalid) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
    const file = path.join(dir, "state.json");
    const text = JSON.stringify(raw);
    fs.writeFileSync(file, text);
    assert.throws(() => openState(file), /state:/, text);
    assert.equal(fs.readFileSync(file, "utf8"), text);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune uses the date segment, not the shop prefix", () => {
  const digits = "13277198|2026-12-20|39600";
  const past = "shop|2026-12-01|39600";
  const future = "shop|2026-12-20|39600";
  const { file, dir } = stateFile([digits, past, future]);
  const state = openState(file);
  state.prune("2026-12-09");

  assert.equal(state.has(digits), true);
  assert.equal(state.has(past), false);
  assert.equal(state.has(future), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("all current and legacy slot-key grammars remain accepted", () => {
  const keys = [
    "shop|2024-02-29|0",
    "shop|2024-02-29|86399|20",
    "shop|2024-02-29|39600|instant",
    "shop|2024-02-29|39600|waitlist",
    "shop|2024-02-29|39600|1|instant",
    "shop|2024-02-29|39600|2|waitlist",
    "shop|2024-02-29|39600|2|1709164800",
    "shop|2024-02-29|39600|2|instant|1709164800",
    "dishcult:stangl|2024-02-29|39600|2|instant",
  ];
  const { file, dir } = stateFile(keys);
  const state = openState(file);
  assert.deepEqual([...state.seen], keys);
  fs.rmSync(dir, { recursive: true, force: true });
});

for (const key of [
  "no-separators",
  "shop|2026-12-20",
  "|2026-12-20|39600|1",
  "shop|2026-02-29|39600|1",
  "shop|2026-13-01|39600|1",
  "shop|2026-12-20|86400|1",
  "shop|2026-12-20|1.5|1",
  "shop|2026-12-20|039600|1",
  "shop|2026-12-20|39600|0",
  "shop|2026-12-20|39600|21",
  "shop|2026-12-20|39600|1.5",
  "shop|2026-12-20|39600|pending",
  "shop|2026-12-20|39600|1|pending",
  "shop|2026-12-20|39600|instant|1",
  "shop|2026-12-20|39600|1|instant|extra",
  "shop|2026-12-20|39600|instant|1709164800",
  "shop|2026-12-20|39600|1|waitlist|1709164800|extra",
]) {
  test(`state rejects malformed or unsupported key ${JSON.stringify(key)}`, () => {
    const { file, dir } = stateFile([key]);
    const original = fs.readFileSync(file, "utf8");
    assert.throws(() => openState(file), /not a supported slot key/);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("attempted and announced persist independently and match seating across party keys", () => {
  const legacy = "shop|2026-12-20|39600|1";
  const retry = "shop|2026-12-20|39600|2";
  const identity = { provider: "tablecheck", shop: "shop", date: "2026-12-20", seconds: 39600, mode: null };
  const { file, dir } = stateFile([legacy]);
  let state = openState(file);
  assert.equal(state.bookingBlocked(identity), true, "legacy seen conservatively blocks checkout");
  assert.equal(state.wasAttempted(identity), false, "legacy seen does not prove checkout ran");
  assert.equal(state.bookingBlocked({ ...identity, seconds: 39601 }), false);
  assert.equal(state.bookingBlocked({ ...identity, mode: "waitlist" }), false);
  assert.equal(state.has(legacy), true);

  state.attempt(retry);
  state.save();
  state = openState(file);
  assert.equal(state.wasAttempted(identity), true);
  assert.equal(state.has(retry), false);

  state.add(retry);
  state.save();
  state = openState(file);
  assert.equal(state.has(retry), true);
  assert.equal(state.wasAttempted(identity), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a provider-qualified key matches its own provider only, and a bare key matches every provider sharing the shop id", () => {
  const tablecheck = { provider: "tablecheck", shop: "shared", date: "2026-12-20", seconds: 39600, mode: null };
  const dishcult = { ...tablecheck, provider: "dishcult" };
  const own = "tablecheck:shared|2026-12-20|39600|2";
  const { file, dir } = stateFile([own]);
  let state = openState(file);
  assert.equal(state.has(own), true);
  assert.equal(state.bookingBlocked(tablecheck), true);
  assert.equal(state.bookingBlocked(dishcult), false, "another provider's slot is not this seating");

  state.attempt("dishcult:shared|2026-12-20|39600|2");
  state.save();
  state = openState(file);
  assert.equal(state.wasAttempted(dishcult), true);
  assert.equal(state.wasAttempted(tablecheck), false, "an announced slot is not an attempt");

  state.add("shared|2026-12-20|39600|4");
  state.save();
  state = openState(file);
  assert.equal(state.bookingBlocked(dishcult), true, "a bare key blocks the same shop id on any provider");
  assert.equal(state.bookingBlocked(tablecheck), true);
  assert.equal(state.wasAttempted(tablecheck), false, "a bare announced key still does not prove a checkout ran");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("legacy party-less keys match their mode without treating it as a party", () => {
  const { file, dir } = stateFile([
    "shop|2026-12-20|39600|instant",
    "shop|2026-12-20|43200",
  ]);
  const state = openState(file);
  const identity = { provider: "resy", shop: "shop", date: "2026-12-20", seconds: 39600, mode: "instant" };
  assert.equal(state.bookingBlocked(identity), true);
  assert.equal(state.bookingBlocked({ ...identity, mode: "waitlist" }), false);
  assert.equal(state.bookingBlocked({ ...identity, seconds: 43200, mode: null }), true);
  assert.equal(state.wasAttempted(identity), false, "legacy seen is not evidence of checkout");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("current-main epoch keys load and distinguish fold instants while legacy keys still match", () => {
  const first = "shop|2026-11-01|5400|2|instant|1793503200";
  const second = "shop|2026-11-01|5400|2|instant|1793506800";
  const legacy = "shop|2026-11-01|5400|2|instant";
  const { file, dir } = stateFile([first, second, legacy]);
  const state = openState(file);
  const identity = { provider: "tablecheck", shop: "shop", date: "2026-11-01", seconds: 5400, mode: "instant" };
  assert.equal(state.bookingBlocked({ ...identity, epoch: 1793503200 }), true);
  assert.equal(state.bookingBlocked({ ...identity, epoch: 1793506800 }), true);
  assert.equal(state.bookingBlocked({ ...identity, epoch: 1793510400 }), true, "an unqualified legacy key remains a conservative match");

  const epochOnly = stateFile([first]);
  const folded = openState(epochOnly.file);
  assert.equal(folded.bookingBlocked({ ...identity, epoch: 1793503200 }), true);
  assert.equal(folded.bookingBlocked({ ...identity, epoch: 1793506800 }), false, "a different qualified instant is not the same seating");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(epochOnly.dir, { recursive: true, force: true });
});

test("prune expires attempted keys too", () => {
  const past = "shop|2026-12-01|39600|2";
  const future = "shop|2026-12-20|39600|2";
  const { file, dir } = stateFile([]);
  const state = openState(file);
  state.attempt(past);
  state.attempt(future);
  state.prune("2026-12-09");
  state.save();

  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(raw.attempted, [future]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Tokyo global time cannot prune New York's current-day seen or attempted keys", () => {
  const current = "new-york|2026-12-10|68400|2|instant";
  const { file, dir } = stateFile([current]);
  const state = openState(file);
  state.attempt(current);
  const shops = [{ timezone: "Asia/Tokyo" }, { timezone: "America/New_York" }];

  const beforeNewYorkMidnight = Date.parse("2026-12-11T04:59:00Z");
  assert.equal(earliestShopDate(shops, beforeNewYorkMidnight), "2026-12-10");
  state.prune(earliestShopDate(shops, beforeNewYorkMidnight), beforeNewYorkMidnight);
  assert.equal(state.has(current), true);
  assert.equal(state.bookingBlocked({ provider: "resy", shop: "new-york", date: "2026-12-10", seconds: 68400, mode: "instant" }), true);

  const afterNewYorkMidnight = Date.parse("2026-12-11T05:00:00Z");
  assert.equal(earliestShopDate(shops, afterNewYorkMidnight), "2026-12-11");
  state.prune(earliestShopDate(shops, afterNewYorkMidnight), afterNewYorkMidnight);
  assert.equal(state.has(current), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("unknown paid attempts block their shop/date and clear only for the resolved attempt", () => {
  const { file, dir } = stateFile([]);
  const state = openState(file);
  const slot = {
    shop: { provider: "tablecheck", shop: "shop", timezone: "Asia/Tokyo" },
    date: "2026-12-20",
    seconds: 39600,
    mode: null,
    epoch: 1,
    party: 1,
  };
  state.startUnknown(slot);
  state.startUnknown({ ...slot, party: 2 });
  assert.equal(state.unknown.length, 1);
  assert.equal(state.hasUnknown(slot.shop, slot.date), true);
  assert.equal(state.hasUnknown(slot.shop, "2026-12-21"), false);
  assert.equal(state.hasUnknown({ ...slot.shop, shop: "other" }, slot.date), false);

  state.resolveUnknown({ ...slot, seconds: 39601 });
  assert.equal(state.unknown.length, 1, "a different time cannot resolve the attempt");
  state.resolveUnknown(slot);
  assert.equal(state.unknown.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("pending checkout alerts persist only safe public display fields and clear on delivery", () => {
  const { file, dir } = stateFile([]);
  const state = openState(file);
  const slot = {
    key: "fake-shop|2026-12-20|68400|2",
    keys: ["fake-shop|2026-12-20|68400|2"],
    shop: {
      provider: "tablecheck",
      shop: "fake-shop",
      name: "Fake Shop",
      locale: "en",
      timezone: "Asia/Tokyo",
    },
    date: "2026-12-20",
    seconds: 68400,
    mode: null,
    epoch: 1793530800,
    party: 2,
    parties: [2],
    unknown: true,
    // Deliberately dangerous provider data must not be copied into the ledger.
    url: "https://www.tablecheck.com/en/shops/fake-shop/reserve/review?session=secret",
    configToken: "booking-token",
    rawResponse: "private-response",
  };
  state.deferNotification(slot);
  state.save();

  const raw = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(raw, /review|secret|booking-token|private-response/);
  assert.match(raw, /https:\/\/www\.tablecheck\.com\/en\/shops\/fake-shop\/reserve/);
  const restored = openState(file);
  assert.deepEqual(restored.pendingSlots(), [{
    key: slot.key,
    keys: slot.keys,
    shop: { provider: "tablecheck", shop: "fake-shop", name: "Fake Shop", timezone: "Asia/Tokyo", targets: [], booking: { enabled: false, pay: false } },
    bookingBlocked: true,
    date: slot.date,
    seconds: slot.seconds,
    mode: null,
    epoch: slot.epoch,
    party: 2,
    parties: [2],
    attempted: true,
    unknown: true,
    url: "https://www.tablecheck.com/en/shops/fake-shop/reserve",
  }]);
  restored.clearPending(slot);
  assert.deepEqual(restored.pendingSlots(), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("unknown paid attempts survive until their shop-local booking date is past", () => {
  const { file, dir } = stateFile([]);
  const state = openState(file);
  state.startUnknown({
    shop: { provider: "tablecheck", shop: "shop", timezone: "America/Los_Angeles" },
    date: "2026-12-10",
    seconds: 39600,
    mode: null,
    epoch: 1,
    party: 1,
  });

  // It is already December 11 in the global config timezone, but still the
  // booking date in Los Angeles. Pruning now could re-enable a future slot.
  state.prune("2026-12-11", Date.parse("2026-12-11T07:59:00Z"));
  assert.equal(state.unknown.length, 1);
  state.prune("2026-12-11", Date.parse("2026-12-11T08:00:00Z"));
  assert.equal(state.unknown.length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("observation values persist beside legacy seen keys and prune by their date segment", () => {
  const { file, dir } = stateFile(["shop|2026-12-20|36000|2"], {
    "area|baseline": true,
    "area|2026-12-01|offer": 0,
    "area|2026-12-20|offer": 4,
    "area|channels": ["3", "7"],
  });
  const state = openState(file);
  state.save();
  const loaded = openState(file);
  assert.equal(loaded.has("shop|2026-12-20|36000|2"), true);
  assert.equal(loaded.getValue("area|2026-12-20|offer"), 4);
  assert.deepEqual(loaded.getValue("area|channels"), ["3", "7"]);
  // Global pruning never touches observations: each scan expires them in its
  // own shop timezone.
  loaded.prune("2026-12-09");
  assert.equal(loaded.getValue("area|2026-12-01|offer"), 0);
  loaded.pruneValues("2026-12-09", "area|");
  assert.equal(loaded.getValue("area|2026-12-01|offer"), undefined);
  assert.equal(loaded.getValue("area|2026-12-20|offer"), 4);
  assert.equal(loaded.getValue("area|baseline"), true);
  assert.deepEqual(loaded.getValue("area|channels"), ["3", "7"], "an undated value is never pruned");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("retainValues drops the observations of sources no longer configured and reports the cleanup", () => {
  const { file, dir } = stateFile(["shop|2026-12-20|36000|2"], {
    "area-a|baseline": true,
    "area-a|2026-12-20|offer": 4,
    "area-b|baseline": true,
    "area-b|channels": ["3"],
    "area-b|2026-12-20|offer": 1,
  });
  const state = openState(file);
  assert.equal(state.retainValues(["area-a"]), true);
  assert.deepEqual([...state.valueKeys()].sort(), ["area-a|2026-12-20|offer", "area-a|baseline"]);
  assert.equal(state.retainValues(["area-a", "area-c"]), false, "nothing left to drop");

  // A config without an observing provider holds no observations at all.
  assert.equal(state.retainValues([]), true);
  assert.deepEqual(state.valueKeys(), []);
  assert.equal(state.has("shop|2026-12-20|36000|2"), true, "slot keys are not observations");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("legacy state without a values map remains readable", () => {
  const { file, dir } = stateFile(["old|2026-12-20|1"]);
  const state = openState(file);
  assert.equal(state.getValue("missing"), undefined);
  assert.deepEqual(state.valueKeys(), []);
  state.setValue("new", 0);
  state.deleteValue("new");
  state.save();
  assert.equal(openState(file).has("old|2026-12-20|1"), true);
  fs.rmSync(dir, { recursive: true, force: true });
});