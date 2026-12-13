import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openCheckoutClaim } from "../src/claims.mjs";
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
    assert.throws(() => openState(file), /state:/, text);
    assert.equal(fs.readFileSync(file, "utf8"), text);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every old unknown payment is reconciled in order and attempted keys join seen", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  const lines = [];
  const log = { warn: (event, data) => lines.push({ event, ...data }) };
  const unknown = {
    provider: "tablecheck", shop: "paid", date: "2099-12-20", seconds: 68400, mode: null, epoch: 4102513200,
    party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-02T00:00:00.000Z",
  };
  const first = { ...unknown, shop: "first", createdAt: "2026-12-01T00:00:00.000Z" };
  const past = { ...unknown, shop: "past", date: "2020-01-01", createdAt: "2026-11-01T00:00:00.000Z" };
  const attempted = ["tablecheck:shop|2099-12-20|39600|1", "tablecheck:shop|2099-12-20|39600|2"];
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, attempted, unknown: [unknown, first, past] }));

  const claim = openCheckoutClaim(file);
  const state = openState(file, claim, log);
  assert.deepEqual(lines.map((line) => [line.event, line.shop]), [
    ["state-migrated", "past"], ["state-migration-deferred", "first"], ["state-migration-deferred", "paid"],
  ]);
  assert.deepEqual(claim.read(), {
    provider: "tablecheck", shop: "past", date: "2020-01-01", time: "19:00", epoch: 4102513200, timezone: "Asia/Tokyo",
    pay: true, pid: null, startedAt: "2026-11-01T00:00:00.000Z", status: "unknown",
  });
  assert.equal(claim.take({}), false, "checkout stays paused");
  assert.deepEqual([...state.seen].sort(), attempted, "an attempted seating never books again");
  let saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal("attempted" in saved, false);
  assert.deepEqual(saved.unknown, [first, unknown], "later unknowns stay durable while the first is reconciled");

  // Reopening after each reconciliation reveals the next unknown, including a
  // past-date payment, and never a free checkout.
  for (const [index, record] of [first, unknown].entries()) {
    fs.rmSync(claim.file);
    lines.length = 0;
    openState(file, claim, log);
    const expected = [["state-migrated", record.shop], ...(index === 0 ? [["state-migration-deferred", "paid"]] : [])];
    assert.deepEqual(lines.map((line) => [line.event, line.shop]), expected);
    assert.equal(claim.read().shop, record.shop);
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.unknown?.length ?? 0, index === 0 ? 1 : 0);
    assert.equal(claim.take({}), false);
  }

  // A restart with a claim present changes neither the claim nor the remaining queue.
  lines.length = 0;
  openState(file, claim, log);
  assert.deepEqual(lines, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("ordinary stale saves never resurrect a reconciled unknown queue", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  const first = {
    provider: "tablecheck", shop: "first", date: "2099-12-20", seconds: 68400, mode: null, epoch: 4102513200,
    party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-01T00:00:00.000Z",
  };
  const second = { ...first, shop: "second", createdAt: "2026-12-02T00:00:00.000Z" };
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, unknown: [first, second] }));
  const claim = openCheckoutClaim(file);
  const log = { warn() {} };
  const stale = openState(file, claim, log);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).unknown, [second]);

  fs.rmSync(claim.file);
  openState(file, claim, log);
  assert.equal(claim.read().shop, "second");
  assert.equal("unknown" in JSON.parse(fs.readFileSync(file, "utf8")), false, "the second unknown was reconciled into the claim");

  stale.add("tablecheck:shop|2099-12-20|72000|2");
  stale.save();
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal("unknown" in saved, false, "the stale writer carried the current empty disk queue");
  assert.deepEqual(saved.seen, ["tablecheck:shop|2099-12-20|72000|2"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a racing migrator does not rewrite the queue read before the winner migrated", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const first = {
    provider: "tablecheck", shop: "first", date: "2099-12-20", seconds: 68400, mode: null, epoch: 4102513200,
    party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-01T00:00:00.000Z",
  };
  const second = { ...first, shop: "second", createdAt: "2026-12-02T00:00:00.000Z" };
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, unknown: [first, second] }));
  const log = { warn() {} };
  let loser;
  let stateRenames = 0;
  const renameSync = fs.renameSync;
  t.mock.method(fs, "renameSync", function (from, to) {
    if (to === file) {
      stateRenames++;
      if (!loser) loser = openState(file, openCheckoutClaim(file), log);
    }
    return renameSync.call(this, from, to);
  });

  const winnerClaim = openCheckoutClaim(file);
  openState(file, winnerClaim, log);
  assert.ok(loser, "the loser opened after the winner took the claim but before its state write");
  assert.equal(stateRenames, 1, "only the actual migrator wrote the legacy queue");
  assert.equal(winnerClaim.read().shop, "first");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).unknown, [second]);

  loser.add("tablecheck:shop|2099-12-20|72000|2");
  loser.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).unknown, [second], "the loser's ordinary save carried the winner's queue");
});

test("after taking a fresh claim, a queued unknown replaces it without a release window", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  const unknown = {
    provider: "tablecheck", shop: "next", date: "2099-12-20", seconds: 68400, mode: null, epoch: 4102513200,
    party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-01T00:00:00.000Z",
  };
  const previous = { ...unknown, shop: "previous", createdAt: "2026-11-01T00:00:00.000Z" };
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, unknown: [previous, unknown] }));
  const claim = openCheckoutClaim(file);
  const state = openState(file, claim, { warn() {} });
  fs.rmSync(claim.file);
  assert.equal(claim.take({ provider: "tablecheck", shop: "new", date: "2099-12-21", time: "20:00", pay: true }), true);
  assert.equal(state.afterTake(), "migrated");
  assert.deepEqual(claim.read(), {
    provider: "tablecheck", shop: "next", date: "2099-12-20", time: "19:00", epoch: 4102513200,
    timezone: "Asia/Tokyo", pay: true, pid: null, startedAt: unknown.createdAt, status: "unknown",
  });
  assert.equal("unknown" in JSON.parse(fs.readFileSync(file, "utf8")), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("afterTake sorts and shifts the current disk queue, not the ledger opened before acquisition", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  const a = {
    provider: "tablecheck", shop: "A", date: "2099-12-20", seconds: 68400, mode: null, epoch: 4102513200,
    party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-01T00:00:00.000Z",
  };
  const b = { ...a, shop: "B", createdAt: "2026-12-02T00:00:00.000Z" };
  const c = { ...a, shop: "C", createdAt: "2026-12-03T00:00:00.000Z" };
  fs.writeFileSync(file, JSON.stringify(EMPTY));
  const claim = openCheckoutClaim(file);
  const stale = openState(file, claim, { warn() {} });
  // The open-time ledger is empty. A current disk queue can still appear
  // before this process wins the claim, and need not already be sorted.
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, unknown: [c, a, b] }));
  assert.equal(claim.take({ provider: "tablecheck", shop: "new", date: "2099-12-21", time: "20:00", pay: true }), true);
  assert.equal(stale.afterTake(), "migrated");
  assert.equal(claim.read().shop, "A");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).unknown.map((record) => record.shop), ["B", "C"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("afterTake disk failure retains the owned claim and never shifts the queue", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, JSON.stringify(EMPTY));
  const claim = openCheckoutClaim(file);
  const state = openState(file, claim, { warn() {} });
  assert.equal(claim.take({ provider: "tablecheck", shop: "new", date: "2099-12-21", time: "20:00", pay: true }), true);
  const owned = claim.read();
  const broken = '{"seen":[],"pending":[],"unknown":[';
  fs.writeFileSync(file, broken);
  assert.throws(() => state.afterTake(), /invalid JSON/);
  assert.deepEqual(claim.read(), owned, "the unstarted owned claim remains fail-closed");
  assert.equal(fs.readFileSync(file, "utf8"), broken, "the queue remains for operator repair");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("after-take conversion refuses a deleted or changed claim and never releases it", () => {
  for (const change of ["delete", "replace"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatgoblin-state-"));
    const file = path.join(dir, "state.json");
    const unknown = {
      provider: "tablecheck", shop: "next", date: "2099-12-20", seconds: 68400, mode: null, epoch: 4102513200,
      party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-01T00:00:00.000Z",
    };
    const previous = { ...unknown, shop: "previous", createdAt: "2026-11-01T00:00:00.000Z" };
    fs.writeFileSync(file, JSON.stringify({ ...EMPTY, unknown: [previous, unknown] }));
    const claim = openCheckoutClaim(file);
    const state = openState(file, claim, { warn() {} });
    fs.rmSync(claim.file);
    assert.equal(claim.take({ provider: "tablecheck", shop: "new", date: "2099-12-21", time: "20:00", pay: true }), true);
    if (change === "delete") fs.rmSync(claim.file);
    else fs.writeFileSync(claim.file, JSON.stringify({ ...claim.read(), shop: "other" }));
    const before = claim.read();
    assert.equal(state.afterTake(), "blocked");
    assert.deepEqual(claim.read(), before, "conversion left the deleted or foreign claim alone");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).unknown, [unknown], "a failed conversion did not shift the queue");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed old checkout entry still stops startup", () => {
  const unknown = {
    provider: "resy", shop: "paid", date: "2099-12-20", seconds: 68400, mode: null, epoch: 4102513200,
    party: 2, timezone: "Asia/Tokyo", createdAt: "2026-12-01T00:00:00.000Z",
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
  const state = openState(file);
  state.prune("2026-12-09");

  assert.equal(state.has(digits), true);
  assert.equal(state.has(past), false);
  assert.equal(state.has(future), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a Hot Pepper slot after midnight survives observe, announced checks, prune, save and reload", () => {
  const late = "hotpepper:J001231778|2026-12-20|88200|2";
  const { file, dir } = stateFile([]);
  const state = openState(file);
  state.observePositive(late);
  state.add(late);
  assert.equal(state.announced({ provider: "hotpepper", shop: "J001231778", date: "2026-12-20", seconds: 88200, mode: null }), true);
  state.prune("2026-12-19");
  state.save();
  assert.equal(openState(file).has(late), true);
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
    assert.throws(() => openState(file), /not a supported slot key/);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("a state saved before slot observations loads with none and keeps its file until something changes", () => {
  const key = "tablecheck:shop|2026-12-20|39600|2";
  const { file, dir } = stateFile([key]);
  const original = fs.readFileSync(file, "utf8");
  const state = openState(file);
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

test("an announced seating blocks checkout and survives a save", () => {
  const announced = "tablecheck:shop|2026-12-20|39600|1";
  const retry = "tablecheck:shop|2026-12-20|39600|2";
  const identity = { provider: "tablecheck", shop: "shop", date: "2026-12-20", seconds: 39600, mode: null };
  const { file, dir } = stateFile([announced]);
  let state = openState(file);
  assert.equal(state.announced(identity), true, "an announced seating blocks checkout");
  assert.equal(state.announced({ ...identity, seconds: 39601 }), false);
  assert.equal(state.announced({ ...identity, mode: "waitlist" }), false);
  assert.equal(state.has(announced), true);

  state.add(retry);
  state.save();
  state = openState(file);
  assert.equal(state.has(retry), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a provider-qualified key matches its own provider only", () => {
  const tablecheck = { provider: "tablecheck", shop: "shared", date: "2026-12-20", seconds: 39600, mode: null };
  const dishcult = { ...tablecheck, provider: "dishcult" };
  const own = "tablecheck:shared|2026-12-20|39600|2";
  const { file, dir } = stateFile([own]);
  const state = openState(file);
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
  const state = openState(file);
  const identity = { provider: "tablecheck", shop: "shop", date: "2026-11-01", seconds: 5400, mode: "instant" };
  assert.equal(state.announced({ ...identity, epoch: 1793503200 }), true);
  assert.equal(state.announced({ ...identity, epoch: 1793506800 }), true);
  assert.equal(state.announced({ ...identity, epoch: 1793510400 }), true, "a key without an epoch remains a conservative match");

  const epochOnly = stateFile([first]);
  const folded = openState(epochOnly.file);
  assert.equal(folded.announced({ ...identity, epoch: 1793503200 }), true);
  assert.equal(folded.announced({ ...identity, epoch: 1793506800 }), false, "a different qualified instant is not the same seating");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(epochOnly.dir, { recursive: true, force: true });
});

test("prune expires announced keys and observations", () => {
  const past = "tablecheck:shop|2026-12-01|39600|2";
  const future = "tablecheck:shop|2026-12-20|39600|2";
  const { file, dir } = stateFile([]);
  const state = openState(file);
  state.add(past);
  state.add(future);
  state.observePositive(past);
  state.observePositive(future);
  state.prune("2026-12-09");
  state.save();

  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(raw.seen, [future]);
  assert.deepEqual(raw.observations.map((record) => record.key), [future]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("Tokyo global time cannot prune New York's current-day keys", () => {
  const current = "resy:new-york|2026-12-10|68400|2|instant";
  const { file, dir } = stateFile([current]);
  const state = openState(file);
  const shops = [{ timezone: "Asia/Tokyo" }, { timezone: "America/New_York" }];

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

test("pending checkout alerts persist only safe public display fields and clear on delivery", () => {
  const { file, dir } = stateFile([]);
  const state = openState(file);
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

test("two writers keep seen and carry pending without adopting it; runtime corruption fails closed", () => {
  const { file, dir } = stateFile([]);
  const lines = [];
  const a = openState(file, null, { warn: (event, data) => lines.push({ event, ...data }) });
  const b = openState(file);
  const pendingSlot = (key) => ({
    keys: [key], shop: { provider: "tablecheck", shop: "fake-shop", name: "Fake Shop", timezone: "Asia/Tokyo" },
    date: key.split("|")[1], seconds: Number(key.split("|")[2]), mode: null, epoch: 1793530800, parties: [2], unknown: false,
  });
  const ka = "tablecheck:fake-shop|2099-12-20|68400|2";
  const kb = "tablecheck:fake-shop|2099-12-20|72000|2";
  b.add(kb);
  b.deferNotification(pendingSlot(kb));
  b.save();
  a.add(ka);
  a.save();
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(saved.seen, [ka, kb]);
  assert.deepEqual(saved.pending.map((record) => record.keys), [[kb]], "a stale writer preserves the other alert");
  assert.deepEqual(a.pendingSlots(), [], "carrying an alert does not adopt its delivery");

  // A pruned key stays pruned after another save merges.
  a.prune("2100-01-01");
  a.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).seen, []);

  // A file broken under a running watcher is preserved byte for byte. Saving
  // fails closed instead of dropping alerts or legacy unknown payments.
  const broken = "{broken";
  fs.writeFileSync(file, broken);
  a.add(ka);
  assert.throws(() => a.save(), /invalid JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), broken);
  assert.deepEqual(lines, [], "a runtime disk failure is not a skippable merge warning");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a save restores what another process's write dropped, though this process changed nothing", () => {
  const key = "tablecheck:shop|2026-12-20|39600|2";
  const { file, dir } = stateFile([]);
  const state = openState(file);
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

test("a stale writer carries an unknown pending alert, but successful delivery does not resurrect it", () => {
  const { file, dir } = stateFile([]);
  const stale = openState(file);
  const owner = openState(file);
  const slot = {
    keys: ["tablecheck:fake-shop|2099-12-20|68400|2"],
    shop: { provider: "tablecheck", shop: "fake-shop", name: "Fake Shop", timezone: "Asia/Tokyo" },
    date: "2099-12-20", seconds: 68400, mode: null, epoch: 4102513200, parties: [2], unknown: true,
  };
  owner.deferNotification(slot);
  owner.save();
  stale.add("tablecheck:fake-shop|2099-12-20|72000|2");
  stale.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending.map((record) => record.seconds), [68400]);

  owner.clearPending(slot);
  owner.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("prune expires carried disk pending without losing valid concurrent merges", (t) => {
  const { file, dir } = stateFile([]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stale = openState(file);
  stale.setValue("area|baseline", true);
  const pending = (seconds, date) => ({
    keys: [`tablecheck:fake-shop|${date}|${seconds}|2`], provider: "tablecheck", shop: "fake-shop", name: "Fake Shop",
    date, seconds, mode: null, epoch: 4102513200, parties: [2], timezone: "Asia/Tokyo",
    url: "https://www.tablecheck.com/en/shops/fake-shop/reserve", unknown: false,
  });
  const mergedKey = "tablecheck:other-shop|2099-12-21|68400|2";
  fs.writeFileSync(file, JSON.stringify({
    ...EMPTY,
    seen: [mergedKey],
    pending: [pending(68400, "2099-12-20"), pending(72000, "2099-12-21")],
    values: { "area|baseline": true },
  }));

  stale.prune("2099-12-21");
  stale.save();
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(saved.pending.map((record) => record.seconds), [72000], "the expired disk alert is not carried back");
  assert.deepEqual(saved.seen, [mergedKey], "the concurrent seen merge is preserved");
  assert.deepEqual(saved.values, { "area|baseline": true }, "valid undated observations are untouched");
  assert.deepEqual(openState(file).pendingSlots().map((record) => record.seconds), [72000]);
});

test("stopped-checkout adoption loads only its pending record and malformed disk fails closed", (t) => {
  const { file, dir } = stateFile([]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = openState(file);
  const pending = (seconds) => ({
    keys: [`tablecheck:fake-shop|2099-12-20|${seconds}|2`], provider: "tablecheck", shop: "fake-shop", name: "Fake Shop",
    date: "2099-12-20", seconds, mode: null, epoch: 4102513200, parties: [2], timezone: "Asia/Tokyo",
    url: "https://www.tablecheck.com/en/shops/fake-shop/reserve", unknown: true,
  });
  const original = pending(68400);
  const sibling = { ...pending(72000), shop: "sibling-shop", keys: ["tablecheck:sibling-shop|2099-12-20|72000|2"] };
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, pending: [original, sibling] }));
  const previousClaim = { provider: "tablecheck", shop: "fake-shop", date: "2099-12-20", time: "19:00" };

  assert.equal(state.adoptPending(previousClaim), true, "the unowned matching alert is adopted");
  assert.equal(state.adoptPending(previousClaim), false, "an already owned alert does not trigger another adoption");
  assert.deepEqual(state.pendingSlots().map((record) => record.seconds), [68400], "only the stopped checkout is adopted");
  state.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending.map((record) => record.seconds), [68400, 72000]);
  state.clearPending(state.pendingSlots()[0]);
  state.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending.map((record) => record.seconds), [72000]);

  const broken = "{broken";
  fs.writeFileSync(file, broken);
  assert.throws(() => state.adoptPending(previousClaim), /invalid JSON/);
  assert.equal(fs.readFileSync(file, "utf8"), broken, "failed adoption preserves safety state");
  assert.deepEqual(state.pendingSlots(), [], "a failed disk read adopts nothing");
});

test("a stale writer cannot make a delivered orphan alert repeat", (t) => {
  const { file, dir } = stateFile([]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = openState(file);
  const record = {
    keys: ["tablecheck:fake-shop|2099-12-20|68400|2"], provider: "tablecheck", shop: "fake-shop", name: "Fake Shop",
    date: "2099-12-20", seconds: 68400, mode: null, epoch: 4102513200, parties: [2], timezone: "Asia/Tokyo",
    url: "https://www.tablecheck.com/en/shops/fake-shop/reserve", unknown: true,
  };
  const previousClaim = { provider: "tablecheck", shop: "fake-shop", date: "2099-12-20", time: "19:00" };
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, pending: [record] }));
  assert.equal(state.adoptPending(previousClaim), true);
  state.clearPending(state.pendingSlots()[0]);
  state.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, []);

  // A writer that read the alert before delivery restores it with an otherwise
  // identical state. It is neither delivered again nor left on disk to repeat.
  fs.writeFileSync(file, JSON.stringify({ ...EMPTY, pending: [record] }));
  assert.equal(state.adoptPending(previousClaim), false);
  assert.deepEqual(state.pendingSlots(), []);
  state.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).pending, []);
  assert.equal(state.adoptPending(previousClaim), false);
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
