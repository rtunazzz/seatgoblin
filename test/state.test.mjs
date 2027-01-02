import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openAlerts, readAlerts } from "../src/alerts.mjs";
import { openCheckoutClaim } from "../src/claims.mjs";
import { earliestShopDate } from "../src/jobs.mjs";
import { openState } from "../src/state.mjs";
import { EMPTY_STATE as EMPTY, openTestAlerts, openTestState } from "./helpers/state.mjs";

function stateFile(seen, values = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, seen, values }));
  return { file, dir };
}

test("a missing state file is fresh, but malformed JSON is fatal and preserved", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  assert.deepEqual([...openTestState(file).seen], []);

  const broken = '{"seen":["shop|2026-12-20|39600|1"],"unknown":[';
  fs.writeFileSync(file, broken);
  assert.throws(() => openTestState(file), /invalid JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), broken);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("state rejects invalid schemas and entries instead of dropping safety records", () => {
  const validObservation = { key: "tablecheck:shop|2026-12-20|68400|2", status: "available", absentSince: null, reopenPending: false };
  const invalid = [
    null,
    [],
    { observations: {} },
    { observations: [null] },
    { observations: [{}] },
    { observations: [{ ...validObservation, key: "shop|2026-12-20|68400|2" }] },
    { observations: [{ ...validObservation, status: "unknown" }] },
    { observations: [{ ...validObservation, absentSince: 1 }] },
    { observations: [{ ...validObservation, status: "missing" }] },
    { observations: [{ ...validObservation, status: "gone", absentSince: -1 }] },
    { observations: [{ ...validObservation, reopenPending: null }] },
    { observations: [{ ...validObservation, extra: true }] },
    { observations: [validObservation, validObservation] },
    { seen: {} },
    { pending: {} },
    { pending: [{}] },
    { seen: ["ok", 1] },
    { seen: ["tablecheck:shop|2026-02-29|39600|1"] },
    { seen: ["tablecheck:shop|2026-12-20|39600|1|instant|extra"] },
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
  // A file without one of the current fields is an older shape, and stops startup too.
  const missing = Object.keys(EMPTY).map((field) => Object.fromEntries(Object.entries(EMPTY).filter(([key]) => key !== field)));
  for (const raw of [...invalid.map((entry) => (entry && !Array.isArray(entry) ? { ...EMPTY, ...entry } : entry)), ...missing]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
    const file = path.join(dir, "state.json");
    const text = JSON.stringify(raw);
    fs.writeFileSync(file, text);
    assert.throws(() => openTestState(file), /state:/, text);
    assert.equal(fs.readFileSync(file, "utf8"), text);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("an old state's earliest unknown payment becomes the checkout claim and attempted keys join seen", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  const lines = [];
  const log = { warn: (event, data) => lines.push({ event, ...data }) };
  const unknown = {
    provider: "tablecheck",
    shop: "paid",
    date: "2099-12-20",
    seconds: 68400,
    mode: null,
    epoch: 4102513200,
    party: 2,
    timezone: "Asia/Tokyo",
    createdAt: "2026-12-02T00:00:00.000Z",
  };
  const attempted = ["tablecheck:shop|2099-12-20|39600|1", "tablecheck:shop|2099-12-20|39600|2"];
  fs.writeFileSync(
    file,
    JSON.stringify({
      ...EMPTY,
      attempted,
      unknown: [
        unknown,
        { ...unknown, shop: "first", createdAt: "2026-12-01T00:00:00.000Z" },
        { ...unknown, date: "2020-01-01" }, // its date has passed, as the old prune dropped it
      ],
    }),
  );

  const state = openState(file, openCheckoutClaim(file), log);
  assert.deepEqual(
    lines.map((line) => [line.event, line.shop]),
    [
      ["state-migrated", "first"],
      ["state-migration-unclaimed", "paid"],
    ],
  );
  const claim = openCheckoutClaim(file);
  assert.deepEqual(claim.read(), {
    provider: "tablecheck",
    shop: "first",
    date: "2099-12-20",
    time: "19:00",
    epoch: 4102513200,
    timezone: "Asia/Tokyo",
    pay: true,
    pid: null,
    startedAt: "2026-12-01T00:00:00.000Z",
    status: "unknown",
  });
  assert.equal(claim.take({}), false, "checkout stays paused");
  assert.deepEqual([...state.seen].sort(), attempted, "an attempted seating never books again");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal("attempted" in saved || "unknown" in saved, false, "the arrays are gone from the file");

  // A restart migrates nothing again.
  lines.length = 0;
  openState(file, claim, log);
  assert.deepEqual(lines, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an old state's unknown pending alert beside a claim on its seating stays an unknown payment", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  const record = {
    keys: ["tablecheck:fake-shop|2099-12-20|68400|2"],
    provider: "tablecheck",
    shop: "fake-shop",
    name: "Fake Shop",
    date: "2099-12-20",
    seconds: 68400,
    mode: null,
    epoch: 4102513200,
    parties: [2],
    timezone: "Asia/Tokyo",
    url: "https://www.tablecheck.com/en/shops/fake-shop/reserve",
    unknown: true,
  };
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, pending: [record] }));
  const claim = openCheckoutClaim(file);
  assert.equal(
    claim.take({ provider: "tablecheck", shop: "fake-shop", date: "2099-12-20", time: "19:00", pay: true, pid: null, status: "unknown" }),
    true,
  );
  const before = fs.readFileSync(claim.file, "utf8");
  openState(file, openCheckoutClaim(file), { warn() {} });
  assert.equal(fs.readFileSync(claim.file, "utf8"), before, "the claim is left as it was");
  assert.deepEqual(
    openTestAlerts(file)
      .pending()
      .slots.map((slot) => [slot.key, slot.unknown]),
    [[record.keys[0], true]],
  );
  assert.equal("pending" in JSON.parse(fs.readFileSync(file, "utf8")), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an old state's pending array becomes one alert file per seating, and the state loses it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  const record = {
    keys: ["tablecheck:fake-shop|2099-12-20|68400|2"],
    provider: "tablecheck",
    shop: "fake-shop",
    name: "Fake Shop",
    date: "2099-12-20",
    seconds: 68400,
    mode: null,
    epoch: 4102513200,
    parties: [2],
    timezone: "Asia/Tokyo",
    url: "https://www.tablecheck.com/en/shops/fake-shop/reserve",
    unknown: true,
  };
  const party1 = { ...record, keys: ["tablecheck:fake-shop|2099-12-20|68400|1"], parties: [1], unknown: false };
  const later = { ...record, keys: ["tablecheck:fake-shop|2099-12-20|72000|2"], seconds: 72000 };
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, pending: [record, party1, later] }));
  openState(file, openCheckoutClaim(file), { warn() {} });
  assert.equal("pending" in JSON.parse(fs.readFileSync(file, "utf8")), false);
  const { unknown, ...stripped } = record;
  assert.deepEqual(
    alertsOf(dir).sort((a, b) => a.seconds - b.seconds),
    [
      { ...stripped, keys: [...record.keys, ...party1.keys], parties: [1, 2] },
      { ...stripped, keys: later.keys, seconds: 72000 },
    ],
  );
  // No claim names either seating, so neither is an unknown payment any more.
  assert.deepEqual(
    openTestAlerts(file)
      .pending()
      .slots.map((slot) => slot.unknown),
    [false, false],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a malformed old pending entry stops startup and converts nothing", () => {
  for (const pending of [{}, [{}], [{ provider: "tablecheck" }]]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
    const file = path.join(dir, "state.json");
    const text = JSON.stringify({ ...EMPTY, pending });
    fs.writeFileSync(file, text);
    assert.throws(() => openState(file, openCheckoutClaim(file), { warn() {} }), /state:/);
    assert.equal(fs.readFileSync(file, "utf8"), text);
    assert.equal(fs.existsSync(path.join(dir, "claims")), false);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed old checkout entry still stops startup", () => {
  const unknown = {
    provider: "resy",
    shop: "paid",
    date: "2099-12-20",
    seconds: 68400,
    mode: null,
    epoch: 4102513200,
    party: 2,
    timezone: "Asia/Tokyo",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
  for (const carried of [
    { attempted: {} },
    { attempted: ["tablecheck:shop|2099-12-20|39600"] },
    { unknown: {} },
    { unknown: [{ provider: "resy" }] },
    { unknown: [{ ...unknown, party: 0 }] },
    { attempted: ["tablecheck:shop|2099-12-20|39600|1"], unknown: [{ ...unknown, extra: true }] },
  ]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
    const file = path.join(dir, "state.json");
    const text = JSON.stringify({ ...EMPTY, ...carried });
    fs.writeFileSync(file, text);
    assert.throws(() => openState(file, openCheckoutClaim(file), { warn() {} }), /state:/, JSON.stringify(carried));
    assert.equal(fs.readFileSync(file, "utf8"), text);
    assert.equal(fs.existsSync(path.join(dir, "claims")), false, "nothing migrated from a file that failed");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("prune uses the date segment, not the shop prefix", () => {
  const digits = "tabelog:13277198|2026-12-20|39600|1";
  const past = "tablecheck:shop|2026-12-01|39600|1";
  const future = "tablecheck:shop|2026-12-20|39600|1";
  const { file, dir } = stateFile([digits, past, future]);
  const state = openTestState(file);
  state.prune("2026-12-09");

  assert.equal(state.has(digits), true);
  assert.equal(state.has(past), false);
  assert.equal(state.has(future), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a Hot Pepper slot after midnight survives observe, announced checks, prune, save and reload", () => {
  const late = "hotpepper:J001231778|2026-12-20|88200|2";
  const { file, dir } = stateFile([]);
  const state = openTestState(file);
  state.observePositive(late);
  state.add(late);
  assert.equal(state.announced({ provider: "hotpepper", shop: "J001231778", date: "2026-12-20", seconds: 88200, mode: null }), true);
  state.prune("2026-12-19");
  state.save();
  assert.equal(openTestState(file).has(late), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("every form of the slot-key grammar is accepted", () => {
  const keys = [
    "tablecheck:shop|2024-02-29|86399|20",
    "hotpepper:J001231778|2024-02-29|107940|2",
    "tablecheck:shop|2024-02-29|0|1|instant",
    "tablecheck:shop|2024-02-29|39600|2|waitlist",
    "tablecheck:shop|2024-02-29|39600|2|1709164800",
    "tablecheck:shop|2024-02-29|39600|2|instant|1709164800",
    "dishcult:stangl|2024-02-29|39600|2|instant",
  ];
  const { file, dir } = stateFile(keys);
  const state = openTestState(file);
  assert.deepEqual([...state.seen], keys);
  fs.rmSync(dir, { recursive: true, force: true });
});

for (const key of [
  "no-separators",
  "tablecheck:shop|2026-12-20",
  "tablecheck:|2026-12-20|39600|1",
  "tablecheck:shop|2026-02-29|39600|1",
  "tablecheck:shop|2026-13-01|39600|1",
  "tablecheck:shop|2026-12-20|107941|1",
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
  "tablecheck:shop|2026-12-20|39600|1|waitlist|1709164800|extra",
  // Forms an older watcher wrote: no provider, no party size, a mode in its place.
  "shop|2026-12-20|39600|1",
  ":shop|2026-12-20|39600|1",
  "unknown:shop|2026-12-20|39600|1",
  "tablecheck:shop|2026-12-20|39600",
  "tablecheck:shop|2026-12-20|39600|instant",
]) {
  test(`state rejects malformed or unsupported key ${JSON.stringify(key)}`, () => {
    const { file, dir } = stateFile([key]);
    const original = fs.readFileSync(file, "utf8");
    assert.throws(() => openTestState(file), /not a supported slot key/);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("a state saved before slot observations loads with none and keeps its file until something changes", () => {
  const key = "tablecheck:shop|2026-12-20|39600|2";
  const { file, dir } = stateFile([key]);
  const original = fs.readFileSync(file, "utf8");
  const state = openTestState(file);
  state.save();
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(state.observePositive(key), null, "an announced key is not new");
  state.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).observations, [
    { key, status: "available", absentSince: null, reopenPending: false },
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("two authoritative absences 60 seconds apart make a slot gone, and its return alerts until acknowledged", () => {
  const key = "tablecheck:shop|2026-12-20|39600|2";
  const scope = { provider: "tablecheck", shop: "shop", date: "2026-12-20", party: 2 };
  const all = () => true;
  const { file, dir } = stateFile([]);
  let state = openTestState(file);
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
  state = openTestState(file);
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
  const state = openTestState(file);
  assert.equal(state.observePositive(key), "new");
  state.observeAbsences(scope, new Set(), () => true, 1000);
  state.observeAbsences(scope, new Set(), () => true, 61_000);
  assert.equal(state.observePositive(key), "new");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a large state costs each job only its own scope", () => {
  const { file, dir } = stateFile([]);
  const state = openTestState(file);
  const date = (i) => `2027-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`;
  const jobs = Array.from({ length: 3000 }, (_, i) => ({
    provider: "tablecheck",
    shop: `shop-${Math.floor(i / 336)}`,
    date: date(i),
    party: 1 + (i % 12),
  }));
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
  const state = openTestState(file);
  for (const key of [first, second, late, elsewhere, otherShop, otherDate]) state.observePositive(key);
  state.observeAbsences(
    { provider: "tablecheck", shop: "shop", date: "2026-12-20", party: 2 },
    new Set(),
    (parsed) => parsed.seconds < 72000,
    2000,
  );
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

test("an announced seating blocks checkout and survives a save", () => {
  const announced = "tablecheck:shop|2026-12-20|39600|1";
  const retry = "tablecheck:shop|2026-12-20|39600|2";
  const identity = { provider: "tablecheck", shop: "shop", date: "2026-12-20", seconds: 39600, mode: null };
  const { file, dir } = stateFile([announced]);
  let state = openTestState(file);
  assert.equal(state.announced(identity), true, "an announced seating blocks checkout");
  assert.equal(state.announced({ ...identity, seconds: 39601 }), false);
  assert.equal(state.announced({ ...identity, mode: "waitlist" }), false);
  assert.equal(state.has(announced), true);

  state.add(retry);
  state.save();
  state = openTestState(file);
  assert.equal(state.has(retry), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a provider-qualified key matches its own provider only", () => {
  const tablecheck = { provider: "tablecheck", shop: "shared", date: "2026-12-20", seconds: 39600, mode: null };
  const dishcult = { ...tablecheck, provider: "dishcult" };
  const own = "tablecheck:shared|2026-12-20|39600|2";
  const { file, dir } = stateFile([own]);
  const state = openTestState(file);
  assert.equal(state.has(own), true);
  assert.equal(state.announced(tablecheck), true);
  assert.equal(state.announced(dishcult), false, "another provider's slot is not this seating");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("epoch keys distinguish fold instants while a key without an epoch matches either", () => {
  const first = "tablecheck:shop|2026-11-01|5400|2|instant|1793503200";
  const second = "tablecheck:shop|2026-11-01|5400|2|instant|1793506800";
  const unqualified = "tablecheck:shop|2026-11-01|5400|2|instant";
  const { file, dir } = stateFile([first, second, unqualified]);
  const state = openTestState(file);
  const identity = { provider: "tablecheck", shop: "shop", date: "2026-11-01", seconds: 5400, mode: "instant" };
  assert.equal(state.announced({ ...identity, epoch: 1793503200 }), true);
  assert.equal(state.announced({ ...identity, epoch: 1793506800 }), true);
  assert.equal(state.announced({ ...identity, epoch: 1793510400 }), true, "a key without an epoch remains a conservative match");

  const epochOnly = stateFile([first]);
  const folded = openTestState(epochOnly.file);
  assert.equal(folded.announced({ ...identity, epoch: 1793503200 }), true);
  assert.equal(folded.announced({ ...identity, epoch: 1793506800 }), false, "a different qualified instant is not the same seating");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(epochOnly.dir, { recursive: true, force: true });
});

test("prune expires announced keys and observations", () => {
  const past = "tablecheck:shop|2026-12-01|39600|2";
  const future = "tablecheck:shop|2026-12-20|39600|2";
  const { file, dir } = stateFile([]);
  const state = openTestState(file);
  state.add(past);
  state.add(future);
  state.observePositive(past);
  state.observePositive(future);
  state.prune("2026-12-09");
  state.save();

  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(raw.seen, [future]);
  assert.deepEqual(
    raw.observations.map((record) => record.key),
    [future],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Tokyo global time cannot prune New York's current-day keys", () => {
  const current = "resy:new-york|2026-12-10|68400|2|instant";
  const { file, dir } = stateFile([current]);
  const state = openTestState(file);
  const shops = [
    { provider: "tablecheck", timezone: "Asia/Tokyo", targets: [] },
    { provider: "resy", timezone: "America/New_York", targets: [] },
  ];

  const beforeNewYorkMidnight = Date.parse("2026-12-11T04:59:00Z");
  assert.equal(earliestShopDate(shops, beforeNewYorkMidnight), "2026-12-10");
  state.prune(earliestShopDate(shops, beforeNewYorkMidnight));
  assert.equal(state.has(current), true);
  assert.equal(state.announced({ provider: "resy", shop: "new-york", date: "2026-12-10", seconds: 68400, mode: "instant" }), true);

  const afterNewYorkMidnight = Date.parse("2026-12-11T05:00:00Z");
  assert.equal(earliestShopDate(shops, afterNewYorkMidnight), "2026-12-11");
  state.prune(earliestShopDate(shops, afterNewYorkMidnight));
  assert.equal(state.has(current), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

const alertsOf = (dir) => {
  const alerts = path.join(dir, "claims", "alerts");
  return fs.existsSync(alerts) ? fs.readdirSync(alerts).map((name) => JSON.parse(fs.readFileSync(path.join(alerts, name), "utf8"))) : [];
};

const pendingSlot = (key) => ({
  keys: [key],
  shop: { provider: "tablecheck", shop: "fake-shop", name: "Fake Shop", timezone: "Asia/Tokyo" },
  date: key.split("|")[1],
  seconds: Number(key.split("|")[2]),
  mode: null,
  epoch: 1793530800,
  parties: [2],
});

test("pending checkout alerts persist only safe public display fields, read unknown from the claim, and clear on delivery", () => {
  const { file, dir } = stateFile([]);
  const claim = openCheckoutClaim(file);
  const state = openState(file, claim);
  const alerts = openAlerts(file, claim);
  const slot = {
    key: "tablecheck:fake-shop|2026-12-20|68400|2",
    keys: ["tablecheck:fake-shop|2026-12-20|68400|2"],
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
  assert.equal(claim.take({ provider: "tablecheck", shop: "fake-shop", date: "2026-12-20", time: "19:00", pay: true }), true);
  alerts.pending().defer(slot);
  state.save();

  const [name] = fs.readdirSync(path.join(dir, "claims", "alerts"));
  assert.equal(name, `${encodeURIComponent("tablecheck|fake-shop|2026-12-20|68400|")}.json`);
  const raw = fs.readFileSync(path.join(dir, "claims", "alerts", name), "utf8");
  assert.doesNotMatch(raw, /review|secret|booking-token|private-response|unknown/);
  assert.match(raw, /https:\/\/www\.tablecheck\.com\/en\/shops\/fake-shop\/reserve/);
  assert.equal("pending" in JSON.parse(fs.readFileSync(file, "utf8")), false, "the state holds no alerts");
  const restored = openAlerts(file, claim);
  const expected = {
    key: slot.key,
    keys: slot.keys,
    shop: {
      provider: "tablecheck",
      shop: "fake-shop",
      name: "Fake Shop",
      timezone: "Asia/Tokyo",
      targets: [],
      booking: { enabled: false, pay: false },
    },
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
  };
  assert.deepEqual(restored.pending().slots, [expected], "a paying claim on its seating makes it unknown");
  for (const status of ["booked", "held"]) {
    fs.writeFileSync(claim.file, JSON.stringify({ ...claim.read(), status }));
    assert.equal(restored.pending().slots[0].unknown, false, status);
  }
  fs.rmSync(claim.file);
  assert.deepEqual(restored.pending().slots, [{ ...expected, unknown: false }], "a deleted claim takes the warning with it");
  restored.clear(slot);
  assert.deepEqual(restored.pending().slots, []);
  assert.deepEqual(alertsOf(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("another writer's save never erases a pending alert, and pruned keys and alerts stay gone", () => {
  const { file, dir } = stateFile([]);
  const a = openTestState(file);
  const b = openTestState(file);
  const ka = "tablecheck:fake-shop|2099-12-20|68400|2";
  const kb = "tablecheck:fake-shop|2099-12-20|72000|2";
  b.add(kb);
  openTestAlerts(file).pending().defer(pendingSlot(kb));
  b.save();
  a.add(ka);
  a.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).seen, [ka, kb]);
  assert.deepEqual(
    alertsOf(dir).map((record) => record.keys),
    [[kb]],
    "the alert survives the other save",
  );
  assert.deepEqual(
    openTestAlerts(file)
      .pending()
      .slots.map((slot) => slot.key),
    [kb],
    "and any watcher can deliver it",
  );
  b.save();
  assert.deepEqual(
    alertsOf(dir).map((record) => record.keys),
    [[kb]],
    "and its own",
  );

  // A pruned key stays pruned after a merge, and a pruned alert after a restart.
  a.prune("2100-01-01");
  openTestAlerts(file).prune("2100-01-01");
  a.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).seen, []);
  assert.deepEqual(alertsOf(dir), []);
  assert.deepEqual(openTestAlerts(file).pending().slots, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a pending alert of another process's running checkout is neither delivered nor cleared here", () => {
  const { file, dir } = stateFile([]);
  const key = "tablecheck:fake-shop|2099-12-20|68400|2";
  const claim = openCheckoutClaim(file);
  // A live process other than this one: the test runner's parent.
  fs.mkdirSync(path.dirname(claim.file), { recursive: true });
  fs.writeFileSync(
    claim.file,
    JSON.stringify({
      pid: process.ppid,
      startedAt: new Date().toISOString(),
      status: "started",
      provider: "tablecheck",
      shop: "fake-shop",
      date: "2099-12-20",
      time: "19:00",
      pay: true,
    }),
  );
  const alerts = openAlerts(file, claim);
  alerts.pending().defer(pendingSlot(key));
  assert.deepEqual(alerts.pending().slots, []);
  alerts.clear(pendingSlot(key));
  assert.equal(alertsOf(dir).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a forgotten key leaves the file at the next save, and only that save skips it", () => {
  const { file, dir } = stateFile([]);
  const key = "tablecheck:fake-shop|2099-12-20|68400|2";
  const state = openTestState(file);
  state.add(key);
  state.save();
  state.forget([key]);
  state.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).seen, []);
  // Another process announcing it afterwards is merged as usual.
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, seen: [key] }));
  state.save();
  assert.equal(state.has(key), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a state broken under a running watcher fails its save and keeps its bytes", () => {
  const { file, dir } = stateFile([]);
  const state = openTestState(file);
  for (const broken of ["{broken", JSON.stringify({ seen: {} })]) {
    fs.writeFileSync(file, broken);
    state.add("tablecheck:fake-shop|2099-12-20|68400|2");
    assert.throws(() => state.save(), /state:/);
    assert.equal(fs.readFileSync(file, "utf8"), broken);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a read-only listing skips a dangling alert link and keeps the readable alerts", () => {
  const { file, dir } = stateFile([]);
  const key = "tablecheck:fake-shop|2099-12-20|68400|2";
  openTestAlerts(file).pending().defer(pendingSlot(key));
  fs.symlinkSync(path.join(dir, "missing.json"), path.join(dir, "claims", "alerts", "x.json"));
  assert.deepEqual(
    readAlerts(file).map((record) => record.keys),
    [[key]],
  );
  assert.deepEqual(
    openTestAlerts(file)
      .pending()
      .slots.map((slot) => slot.key),
    [key],
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an unparseable pending alert throws and is kept", () => {
  const { file, dir } = stateFile([]);
  const alerts = openTestAlerts(file);
  const alert = path.join(dir, "claims", "alerts", "x.json");
  fs.mkdirSync(path.dirname(alert), { recursive: true });
  fs.writeFileSync(alert, "{broken");
  assert.throws(() => alerts.pending().slots, /state:.*x\.json/);
  assert.throws(() => alerts.prune("2100-01-01"), /state:/);
  assert.equal(fs.readFileSync(alert, "utf8"), "{broken");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("only the watcher that leases a pending alert delivers it, and an expired lease is pending again", () => {
  const { file, dir } = stateFile([]);
  const key = "tablecheck:fake-shop|2099-12-20|68400|2";
  // Two watchers of one config, in one process.
  const a = openTestAlerts(file);
  const b = openTestAlerts(file);
  a.pending().defer(pendingSlot(key));
  const slot = { ...a.pending().slots[0] };
  const leased = a.pending().lease(slot);
  assert.equal(leased.length, 1);
  assert.equal(b.pending().lease(slot), null, "a checkout alert another watcher holds is not delivered twice");
  assert.deepEqual(b.pending().slots, [], "nor listed while it is in flight");
  assert.equal(readAlerts(file).length, 1, "a read-only reader still sees it");
  assert.deepEqual(b.pending().lease({ ...slot, attempted: false }), [], "a fresh slot of the seating still alerts");

  a.settle(leased, false);
  assert.equal(b.pending().slots.length, 1, "a failed delivery hands it back");
  const again = b.pending().lease(slot);
  assert.notEqual(again[0], leased[0], "each watcher leases under its own name");
  b.settle(again, true);
  assert.deepEqual(alertsOf(dir), []);
  assert.equal(a.pending().lease(slot), null, "a delivered checkout alert is not posted again");

  // A lease is pending again once it is older than any delivery, even while
  // its process is alive: it may be a watcher that never handed it back.
  a.pending().defer(pendingSlot(key));
  const old = new Date(Date.now() - 16 * 60_000);
  for (const name of fs.readdirSync(path.join(dir, "claims", "alerts"))) fs.utimesSync(path.join(dir, "claims", "alerts", name), old, old);
  const held = a.pending().lease(slot);
  assert.equal(b.pending().slots.length, 0, "a fresh lease of an old alert is in flight");
  fs.utimesSync(held[0], old, old);
  assert.equal(b.pending().slots.length, 1);
  const [name] = fs.readdirSync(path.join(dir, "claims", "alerts"));
  assert.ok(held[0].startsWith(`${path.join(dir, "claims", "alerts", name)}.${process.pid}-`), held[0]);
  assert.doesNotThrow(() => a.settle(held, false), "handing back an expired lease is a no-op");
  assert.deepEqual(fs.readdirSync(path.join(dir, "claims", "alerts")), [name]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a delivery leases only alerts of its one read, and only for their own seating and instant", () => {
  const { file, dir } = stateFile([]);
  const key = "tablecheck:fake-shop|2099-12-20|68400|2";
  const claim = openCheckoutClaim(file);
  // Another live process's checkout of the seating is running.
  fs.mkdirSync(path.dirname(claim.file), { recursive: true });
  const running = {
    pid: process.ppid,
    startedAt: new Date().toISOString(),
    status: "started",
    provider: "tablecheck",
    shop: "fake-shop",
    date: "2099-12-20",
    time: "19:00",
    pay: true,
  };
  fs.writeFileSync(claim.file, JSON.stringify(running));
  const alerts = openAlerts(file, claim);
  alerts.pending().defer(pendingSlot(key));
  const fresh = { ...pendingSlot(key), attempted: false };

  // The read leaves that checkout's alert out; it ends before the lease.
  const pending = alerts.pending();
  assert.deepEqual(pending.slots, []);
  fs.writeFileSync(claim.file, JSON.stringify({ ...running, status: "unknown" }));
  assert.deepEqual(pending.lease(fresh), [], "the fresh slot alerts without taking the checkout's alert");
  assert.equal(alertsOf(dir).length, 1);

  // The other instant of a clock time that occurs twice is another seating.
  const other = { ...fresh, epoch: fresh.epoch + 3600, keys: [`${key}|${fresh.epoch + 3600}`] };
  assert.deepEqual(alerts.pending().lease(other), []);
  alerts.clear(other);
  assert.equal(alertsOf(dir).length, 1);
  assert.equal(alerts.pending().lease(fresh).length, 1, "its own seating and instant leases it");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a save restores what another process's write dropped, though this process changed nothing", () => {
  const key = "tablecheck:shop|2026-12-20|39600|2";
  const { file, dir } = stateFile([]);
  const state = openTestState(file);
  state.add(key);
  state.save();
  // Another process, which never saw the key, replaces the file.
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, seen: [], values: { "area|baseline": true } }));
  state.save();
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(disk.seen, [key]);
  const mtime = fs.statSync(file).mtimeMs;
  state.save();
  assert.equal(fs.statSync(file).mtimeMs, mtime, "an unchanged file is not rewritten");
  // Another process's own observations and values are not ours to restore.
  fs.writeFileSync(file, JSON.stringify({ ...disk, values: { "area|2026-12-20|offer": 2 } }));
  const other = fs.statSync(file).mtimeMs;
  state.save();
  assert.equal(fs.statSync(file).mtimeMs, other, "a change that drops nothing of ours is left alone");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("observation values persist beside slot keys and prune by their date segment", () => {
  const { file, dir } = stateFile(["tablecheck:shop|2026-12-20|36000|2"], {
    "area|baseline": true,
    "area|2026-12-01|offer": 0,
    "area|2026-12-20|offer": 4,
    "area|channels": ["3", "7"],
  });
  const state = openTestState(file);
  state.save();
  const loaded = openTestState(file);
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
  const state = openTestState(file);
  assert.equal(state.retainValues(["area-a"]), true);
  assert.deepEqual([...state.valueKeys()].sort(), ["area-a|2026-12-20|offer", "area-a|baseline"]);
  assert.equal(state.retainValues(["area-a", "area-c"]), false, "nothing left to drop");

  // A config without an observing provider holds no observations at all.
  assert.equal(state.retainValues([]), true);
  assert.deepEqual(state.valueKeys(), []);
  assert.equal(state.has("tablecheck:shop|2026-12-20|36000|2"), true, "slot keys are not observations");
  fs.rmSync(dir, { recursive: true, force: true });
});
