import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { earliestShopDate, openState } from "../src/state.mjs";
import { EMPTY_STATE as EMPTY } from "./helpers/state.mjs";


function stateFile(seen, values = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, seen, values }));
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
  const validObservation = { key: "tablecheck:shop|2026-12-20|68400|2", status: "available", absentSince: null, reopenPending: false };
  const invalid = [
    null,
    [],
    { version: 2 },
    { version: "1" },
    { observations: {} },
    { observations: [null] },
    { observations: [{}] },
    { observations: [{ ...validObservation, key: "bad" }] },
    { observations: [{ ...validObservation, status: "unknown" }] },
    { observations: [{ ...validObservation, absentSince: 1 }] },
    { observations: [{ ...validObservation, status: "missing" }] },
    { observations: [{ ...validObservation, status: "gone", absentSince: -1 }] },
    { observations: [{ ...validObservation, reopenPending: null }] },
    { observations: [{ ...validObservation, extra: true }] },
    { observations: [validObservation, validObservation] },
    { seen: {} },
    { attempted: {} },
    { unknown: {} },
    { pending: {} },
    { pending: [{}] },
    { seen: ["ok", 1] },
    { attempted: [{}] },
    { unknown: [null] },
    { unknown: [[]] },
    { seen: ["tablecheck:shop|2026-02-29|39600|1"] },
    { attempted: ["tablecheck:shop|2026-12-20"] },
    { seen: ["tablecheck:shop|2026-12-20|39600|1|instant|extra"] },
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
  for (const raw of invalid.map((entry) => (entry && !Array.isArray(entry) ? { ...EMPTY, ...entry } : entry))) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
    const file = path.join(dir, "state.json");
    const text = JSON.stringify(raw);
    fs.writeFileSync(file, text);
    assert.throws(() => openState(file), /state:/, text);
    assert.equal(fs.readFileSync(file, "utf8"), text);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy seen-only state remains readable and upgrades without dropping its keys", () => {
  const key = "shop|2026-12-20|39600";
  const { file, dir } = stateFile([]);
  fs.writeFileSync(file, JSON.stringify({ seen: [key] }));
  const state = openState(file);
  assert.equal(state.has(key), true);
  assert.deepEqual(state.valueKeys(), []);
  state.save();
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.seen, [key]);
  assert.equal(saved.observations[0].key, key);
  assert.equal(openState(file).has(key), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("prune uses the date segment, not the shop prefix", () => {
  const digits = "tabelog:13277198|2026-12-20|39600|1";
  const past = "tablecheck:shop|2026-12-01|39600|1";
  const future = "tablecheck:shop|2026-12-20|39600|1";
  const { file, dir } = stateFile([digits, past, future]);
  const state = openState(file);
  state.prune("2026-12-09");

  assert.equal(state.has(digits), true);
  assert.equal(state.has(past), false);
  assert.equal(state.has(future), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("all current and legacy slot-key grammars are accepted", () => {
  const keys = [
    "shop|2024-02-29|0",
    "shop|2024-02-29|86399|20",
    "shop|2024-02-29|39600|instant",
    "shop|2024-02-29|39600|waitlist",
    "shop|2024-02-29|39600|1|instant",
    "shop|2024-02-29|39600|2|waitlist",
    "shop|2024-02-29|39600|2|1709164800",
    "shop|2024-02-29|39600|2|instant|1709164800",
    "tablecheck:shop|2024-02-29|86399",
    "tablecheck:shop|2024-02-29|39600|instant",
    "tablecheck:shop|2024-02-29|39600|2",
    "tablecheck:shop|2024-02-29|39600|2|instant",
    "tablecheck:shop|2024-02-29|39600|2|1709164800",
    "tablecheck:shop|2024-02-29|39600|2|instant|1709164800",
    "dishcult:stangl|2024-02-29|39600|2|instant",
  ];
  const { file, dir } = stateFile(keys);
  const state = openState(file);
  assert.deepEqual([...state.seen], keys);
  fs.rmSync(dir, { recursive: true, force: true });
});

for (const key of [
  "no-separators",
  "tablecheck:shop|2026-12-20",
  "tablecheck:|2026-12-20|39600|1",
  "tablecheck:shop|2026-02-29|39600|1",
  "tablecheck:shop|2026-13-01|39600|1",
  "tablecheck:shop|2026-12-20|86400|1",
  "tablecheck:shop|2026-12-20|1.5|1",
  "tablecheck:shop|2026-12-20|039600|1",
  "tablecheck:shop|2026-12-20|39600|0",
  "tablecheck:shop|2026-12-20|39600|21",
  "tablecheck:shop|2026-12-20|39600|1.5",
  "tablecheck:shop|2026-12-20|39600|pending",
  "tablecheck:shop|2026-12-20|39600|1|pending",
  "tablecheck:shop|2026-12-20|39600|instant|1",
  "tablecheck:shop|2026-12-20|39600|1|instant|extra",
  "tablecheck:shop|2026-12-20|39600|instant|1709164800",
  "tablecheck:shop|2026-12-20|39600|instant|1709164800",
  "shop|2026-12-20|39600|instant|1709164800",
  "shop|2026-02-29|39600",
  ":shop|2026-12-20|39600|1",
  "unknown:shop|2026-12-20|39600|1",
]) {
  test(`state rejects malformed or unsupported key ${JSON.stringify(key)}`, () => {
    const { file, dir } = stateFile([key]);
    const original = fs.readFileSync(file, "utf8");
    assert.throws(() => openState(file), /not a supported slot key/);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("seen keys migrate to versioned baselines without a migration alert or invented timestamp", () => {
  const key = "tablecheck:shop|2026-12-20|39600|2";
  const { file, dir } = stateFile([key]);
  const state = openState(file);
  state.save();
  const migrated = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(migrated.version, 1);
  assert.deepEqual(migrated.observations, [
    { key, status: "available", absentSince: null, reopenPending: false },
  ]);
  assert.equal(state.observePositive(key), null, "an announced key is not new");
  state.save();
  assert.equal(openState(file).observePositive(key), null, "the saved baseline survives restart");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("legacy and current epoch-less baselines adopt party and epoch qualifications without an alert", () => {
  const current = "tablecheck:shop|2026-12-20|39600|2|instant|1793530800";
  for (const legacy of [
    "shop|2026-12-20|39600|instant",
    "shop|2026-12-20|39600|2|instant",
    "tablecheck:shop|2026-12-20|39600|2|instant",
  ]) {
    const { file, dir } = stateFile([legacy]);
    let state = openState(file);
    assert.equal(state.observePositive(current), null, legacy);
    state.save();
    state = openState(file);
    const observations = JSON.parse(fs.readFileSync(file, "utf8")).observations;
    assert.deepEqual(observations, [{ key: current, status: "available", absentSince: null, reopenPending: false }]);
    const scope = { provider: "tablecheck", shop: "shop", date: "2026-12-20", party: 2 };
    state.observeAbsences(scope, new Set(), () => true, 2000);
    state.observeAbsences(scope, new Set(), () => true, 62_000);
    assert.equal(state.observePositive(current), "reopen");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a party-qualified baseline does not suppress another party", () => {
  const { file, dir } = stateFile(["shop|2026-12-20|39600|1|instant|1793530800"]);
  const state = openState(file);
  assert.equal(state.observePositive("tablecheck:shop|2026-12-20|39600|2|instant|1793530800"), "new");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a bare baseline acknowledges only its shop id; a qualified baseline only its provider", () => {
  const legacy = stateFile(["shop|2026-12-20|39600|2"]);
  const both = openState(legacy.file);
  assert.equal(both.observePositive("tablecheck:shop|2026-12-20|39600|2"), null);
  assert.equal(both.observePositive("resy:shop|2026-12-20|39600|2"), null);
  both.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(legacy.file, "utf8")).observations.map((record) => record.key), [
    "resy:shop|2026-12-20|39600|2",
    "tablecheck:shop|2026-12-20|39600|2",
  ]);

  const qualified = stateFile(["tablecheck:shop|2026-12-20|39600|2"]);
  const own = openState(qualified.file);
  assert.equal(own.observePositive("tablecheck:shop|2026-12-20|39600|2"), null);
  assert.equal(own.observePositive("resy:shop|2026-12-20|39600|2"), "new");
  for (const { dir } of [legacy, qualified]) fs.rmSync(dir, { recursive: true, force: true });
});

test("a bare baseline never acknowledges or ages a different shop", () => {
  const { file, dir } = stateFile(["restaurant-a|2026-12-20|39600|2"]);
  const state = openState(file);
  const scope = { provider: "tablecheck", shop: "restaurant-b", date: "2026-12-20", party: 2 };
  state.observeAbsences(scope, new Set(), () => true, 1000);
  state.save();
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).observations[0].status, "available");
  assert.equal(state.observePositive("tablecheck:restaurant-b|2026-12-20|39600|2"), "new");
  assert.equal(state.observePositive("tablecheck:restaurant-a|2026-12-20|39600|2"), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("qualified and party-less baselines age before their first current positive", () => {
  for (const legacy of [
    "tablecheck:shop|2026-12-20|39600|2",
    "shop|2026-12-20|39600|2",
    "shop|2026-12-20|39600",
    "shop|2026-12-20|39600|instant",
  ]) {
    const { file, dir } = stateFile([legacy]);
    const state = openState(file);
    const current = `tablecheck:shop|2026-12-20|39600|2${legacy.endsWith("|instant") ? "|instant" : ""}`;
    const scope = { provider: "tablecheck", shop: "shop", date: "2026-12-20", party: 2 };
    state.observeAbsences(scope, new Set(), () => true, 1000);
    state.save();
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).observations[0].status, "missing", legacy);
    state.observeAbsences(scope, new Set(), () => true, 61_000);
    state.save();
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).observations[0].status, "gone", legacy);
    assert.equal(state.observePositive(current), "reopen", legacy);
    state.acknowledgeReopening(current);
    assert.equal(state.observePositive(current), null, legacy);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a party-less baseline adopts multiple parties with independent reopening acknowledgement", () => {
  const { file, dir } = stateFile(["shop|2026-12-20|39600"]);
  const state = openState(file);
  const first = "tablecheck:shop|2026-12-20|39600|1";
  const second = "tablecheck:shop|2026-12-20|39600|2";
  assert.equal(state.observePositive(first), null);
  assert.equal(state.observePositive(second), null);
  for (const party of [1, 2]) {
    const scope = { provider: "tablecheck", shop: "shop", date: "2026-12-20", party };
    state.observeAbsences(scope, new Set(), () => true, 1000);
    state.observeAbsences(scope, new Set(), () => true, 61_000);
  }
  assert.equal(state.observePositive(first), "reopen");
  state.acknowledgeReopening(first);
  assert.equal(state.observePositive(first), null);
  assert.equal(state.observePositive(second), "reopen", "party one cannot acknowledge party two");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("two authoritative absences 60 seconds apart make a slot gone, and its return alerts until acknowledged", () => {
  const key = "tablecheck:shop|2026-12-20|39600|2";
  const scope = { provider: "tablecheck", shop: "shop", date: "2026-12-20", party: 2 };
  const all = () => true;
  const { file, dir } = stateFile([]);
  let state = openState(file);
  const record = () => JSON.parse(fs.readFileSync(file, "utf8")).observations[0];
  assert.equal(state.observePositive(key), "new");
  assert.equal(state.observePositive(key), "new", "an undelivered opening stays new");
  state.add(key);
  assert.equal(state.observePositive(key), null);

  state.observeAbsences(scope, new Set(), all, 2000);
  state.observeAbsences(scope, new Set(), all, 61_999);
  state.save();
  assert.deepEqual(record(), { key, status: "missing", absentSince: 2000, reopenPending: false });
  assert.equal(state.observePositive(key), null, "a positive before the second absence keeps the original opening");
  state.save();
  assert.deepEqual(record(), { key, status: "available", absentSince: null, reopenPending: false });

  state.observeAbsences(scope, new Set(), all, 70_000);
  state.observeAbsences(scope, new Set(), all, 130_000);
  state.save();
  state = openState(file);
  assert.equal(record().status, "gone");
  assert.equal(state.observePositive(key), "reopen");
  state.observeAbsences(scope, new Set(), all, 140_000);
  assert.equal(state.observePositive(key), "reopen", "an unpresented reopening survives a missing poll");
  state.add(key);
  assert.equal(state.observePositive(key), "reopen", "ordinary delivery does not acknowledge a reopening");
  state.acknowledgeReopening(key);
  assert.equal(state.observePositive(key), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a gone slot that was never delivered comes back new, not available again", () => {
  const key = "tablecheck:shop|2026-12-20|39600|2";
  const scope = { provider: "tablecheck", shop: "shop", date: "2026-12-20", party: 2 };
  const { file, dir } = stateFile([]);
  const state = openState(file);
  assert.equal(state.observePositive(key), "new");
  state.observeAbsences(scope, new Set(), () => true, 1000);
  state.observeAbsences(scope, new Set(), () => true, 61_000);
  assert.equal(state.observePositive(key), "new");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a large state costs each job only its own scope", () => {
  const { file, dir } = stateFile([]);
  const state = openState(file);
  const date = (i) => `2027-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`;
  const jobs = Array.from({ length: 3000 }, (_, i) => ({ provider: "tablecheck", shop: `shop-${Math.floor(i / 336)}`, date: date(i), party: 1 + (i % 12) }));
  for (const job of jobs) {
    for (let n = 0; n < 20; n++) state.observePositive(`tablecheck:${job.shop}|${job.date}|${36000 + n * 900}|${job.party}`);
  }
  const started = performance.now();
  for (const job of jobs) state.observeAbsences(job, new Set(), () => true, 1000);
  assert.ok(performance.now() - started < 1000, `${Math.round(performance.now() - started)} ms`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("absences are scoped to their provider, shop, date, party, and covered keys", () => {
  const first = "tablecheck:shop|2026-12-20|39600|1";
  const second = "tablecheck:shop|2026-12-20|39600|2";
  const late = "tablecheck:shop|2026-12-20|72000|2";
  const elsewhere = "resy:shop|2026-12-20|39600|2";
  const otherShop = "tablecheck:other|2026-12-20|39600|2";
  const otherDate = "tablecheck:shop|2026-12-21|39600|2";
  const { file, dir } = stateFile([]);
  const state = openState(file);
  for (const key of [first, second, late, elsewhere, otherShop, otherDate]) state.observePositive(key);
  state.observeAbsences({ provider: "tablecheck", shop: "shop", date: "2026-12-20", party: 2 }, new Set(), (parsed) => parsed.seconds < 72000, 2000);
  state.save();
  const status = Object.fromEntries(JSON.parse(fs.readFileSync(file, "utf8")).observations.map((record) => [record.key, record.status]));
  assert.deepEqual(status, {
    [first]: "available",
    [second]: "missing",
    [late]: "available",
    [elsewhere]: "available",
    [otherShop]: "available",
    [otherDate]: "available",
  });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("attempted and announced persist independently and match seating across legacy party keys", () => {
  const announced = "shop|2026-12-20|39600|1";
  const retry = "shop|2026-12-20|39600|2";
  const identity = { provider: "tablecheck", shop: "shop", date: "2026-12-20", seconds: 39600, mode: null };
  const { file, dir } = stateFile([announced]);
  let state = openState(file);
  assert.equal(state.bookingBlocked(identity), true, "an announced seating blocks checkout");
  assert.equal(state.wasAttempted(identity), false, "an announced seating does not prove checkout ran");
  assert.equal(state.bookingBlocked({ ...identity, seconds: 39601 }), false);
  assert.equal(state.bookingBlocked({ ...identity, mode: "waitlist" }), false);
  assert.equal(state.has(announced), true);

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

test("a provider-qualified key matches its own provider only", () => {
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
  assert.equal(state.bookingBlocked(dishcult), true, "dishcult's own attempt blocks it");
  state.add("shared|2026-12-20|39600|4");
  state.save();
  state = openState(file);
  assert.equal(state.bookingBlocked(tablecheck), true, "a bare key blocks the same shop id");
  assert.equal(state.bookingBlocked(dishcult), true, "a bare key is provider-agnostic only for that shop");
  assert.equal(state.bookingBlocked({ ...dishcult, shop: "other" }), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("epoch keys distinguish fold instants while a key without an epoch matches either", () => {
  const first = "tablecheck:shop|2026-11-01|5400|2|instant|1793503200";
  const second = "tablecheck:shop|2026-11-01|5400|2|instant|1793506800";
  const unqualified = "tablecheck:shop|2026-11-01|5400|2|instant";
  const { file, dir } = stateFile([first, second, unqualified]);
  const state = openState(file);
  const identity = { provider: "tablecheck", shop: "shop", date: "2026-11-01", seconds: 5400, mode: "instant" };
  assert.equal(state.bookingBlocked({ ...identity, epoch: 1793503200 }), true);
  assert.equal(state.bookingBlocked({ ...identity, epoch: 1793506800 }), true);
  assert.equal(state.bookingBlocked({ ...identity, epoch: 1793510400 }), true, "a key without an epoch remains a conservative match");

  const epochOnly = stateFile([first]);
  const folded = openState(epochOnly.file);
  assert.equal(folded.bookingBlocked({ ...identity, epoch: 1793503200 }), true);
  assert.equal(folded.bookingBlocked({ ...identity, epoch: 1793506800 }), false, "a different qualified instant is not the same seating");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(epochOnly.dir, { recursive: true, force: true });
});

test("prune expires attempted keys too", () => {
  const past = "tablecheck:shop|2026-12-01|39600|2";
  const future = "tablecheck:shop|2026-12-20|39600|2";
  const { file, dir } = stateFile([]);
  const state = openState(file);
  state.attempt(past);
  state.attempt(future);
  state.observePositive(past);
  state.observePositive(future);
  state.prune("2026-12-09");
  state.save();

  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(raw.attempted, [future]);
  assert.deepEqual(raw.observations.map((record) => record.key), [future]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Tokyo global time cannot prune New York's current-day seen or attempted keys", () => {
  const current = "resy:new-york|2026-12-10|68400|2|instant";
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
    reopenedKeys: [],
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

test("observation values persist beside slot keys and prune by their date segment", () => {
  const { file, dir } = stateFile(["tablecheck:shop|2026-12-20|36000|2"], {
    "area|baseline": true,
    "area|2026-12-01|offer": 0,
    "area|2026-12-20|offer": 4,
    "area|channels": ["3", "7"],
  });
  const state = openState(file);
  state.save();
  const loaded = openState(file);
  assert.equal(loaded.has("tablecheck:shop|2026-12-20|36000|2"), true);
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
  const { file, dir } = stateFile(["tablecheck:shop|2026-12-20|36000|2"], {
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
  assert.equal(state.has("tablecheck:shop|2026-12-20|36000|2"), true, "slot keys are not observations");
  fs.rmSync(dir, { recursive: true, force: true });
});
