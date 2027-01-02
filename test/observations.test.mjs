import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { openTestState } from "./helpers/state.mjs";
import { observeScan, commitObservations } from "../src/observations.mjs";
import { availabilityJobs } from "../src/jobs.mjs";

const memoryState = () => openTestState(path.join(process.env.TMPDIR || "/tmp", `unused-${Math.random()}.json`));

function offerScan(stock, { key = "area|2026-12-12|p1|17:00 - 18:00", price = 50 } = {}) {
  const item = { kind: "offer", stateKey: key, name: "Bag", stock, price };
  return {
    kind: "offer",
    prefix: "area",
    baselineKey: "area|baseline",
    items: [item],
    values: { [key]: stock },
  };
}

test("a first scan still reports an offer its caller owes an alert for, and only that one", () => {
  const state = memoryState();
  const owed = "area|2026-12-12|p1|17:00 - 18:00";
  const scan = offerScan(3);
  scan.items.push({ kind: "offer", stateKey: "area|2026-12-12|p2|17:00 - 18:00", name: "Bag", stock: 1, price: 50 });
  scan.values["area|2026-12-12|p2|17:00 - 18:00"] = 1;
  const found = observeScan(state, scan, { unseen: (key) => key === owed });
  assert.deepEqual(
    found.map((item) => [item.stateKey, item.change]),
    [[owed, "new"]],
  );
  assert.equal(state.getValue(owed), undefined, "not seen until delivered");
  assert.equal(state.getValue("area|2026-12-12|p2|17:00 - 18:00"), 1, "the other is the silent baseline");
  assert.equal(state.getValue("area|baseline"), true);
});

test("the first complete offer scan baselines silently, then new and restocked stock alerts", () => {
  const state = memoryState();
  assert.deepEqual(observeScan(state, offerScan(3)), []);
  assert.equal(state.getValue("area|baseline"), true);
  assert.equal(state.getValue("area|2026-12-12|p1|17:00 - 18:00"), 3);

  assert.deepEqual(observeScan(state, offerScan(2)), []);
  assert.equal(state.getValue("area|2026-12-12|p1|17:00 - 18:00"), 2);
  assert.deepEqual(observeScan(state, offerScan(2)), []);

  const restock = observeScan(state, offerScan(5));
  assert.equal(restock.length, 1);
  assert.equal(restock[0].change, "restock");
  assert.equal(restock[0].previous, 2);
  assert.equal(state.getValue(restock[0].stateKey), 2, "delivery has not committed the restock yet");
  commitObservations(state, restock);
  assert.equal(state.getValue(restock[0].stateKey), 5);

  assert.deepEqual(observeScan(state, offerScan(0)), []);
  const restored = observeScan(state, offerScan(5));
  assert.equal(restored[0].change, "restock", "zero stock resets the old high-water mark");
  assert.equal(restored[0].previous, 0);
});

test("a new zero-stock offer is silent and a new day has a distinct identity", () => {
  const state = memoryState();
  observeScan(state, offerScan(0));
  assert.deepEqual(observeScan(state, offerScan(0, { key: "area|2026-12-12|p2|17:00 - 18:00" })), []);
  const tomorrow = observeScan(state, offerScan(3, { key: "area|2026-12-13|p1|17:00 - 18:00" }));
  assert.equal(tomorrow.length, 1);
  assert.equal(tomorrow[0].change, "new");
});

test("an over-price restock updates its observation without an alert", () => {
  const state = memoryState();
  observeScan(state, offerScan(1));
  const found = observeScan(state, offerScan(4, { price: 150 }), { eligible: (item) => item.price <= 100 });
  assert.deepEqual(found, []);
  assert.equal(state.getValue("area|2026-12-12|p1|17:00 - 18:00"), 4);
});

test("global slot pruning cannot delete a still-active Prague offer observation", () => {
  const state = memoryState();
  observeScan(state, offerScan(3), { today: "2026-12-11" });
  // Tokyo has reached 2026-12-13 while the Prague 2026-12-12 pickup is active.
  state.prune("2026-12-13", Date.parse("2026-12-13T00:30:00Z"));
  assert.equal(state.getValue("area|2026-12-12|p1|17:00 - 18:00"), 3);
  assert.deepEqual(observeScan(state, offerScan(3), { today: "2026-12-12" }), []);
  state.pruneValues("2026-12-13", "area|");
  assert.equal(state.getValue("area|2026-12-12|p1|17:00 - 18:00"), undefined);
});

test("an area re-added after its observations were dropped baselines silently", () => {
  const state = memoryState();
  state.setValue("area|baseline", true);
  assert.equal(observeScan(state, offerScan(3))[0].change, "new", "a stale baseline reports the whole inventory");

  state.retainValues(["other-area"]);
  assert.deepEqual(observeScan(state, offerScan(3)), []);
  assert.equal(state.getValue("area|baseline"), true);
  assert.equal(state.getValue("area|2026-12-12|p1|17:00 - 18:00"), 3);
});

const area = {
  provider: "nesnezeno",
  shop: "50.0755,14.4378",
  partySize: 1,
  partySizes: [1, 2, 4],
  targets: [],
  timezone: "Europe/Prague",
};

test("dateless shops produce one job regardless of party sizes and targets", () => {
  const jobs = availabilityJobs([area], Date.now());
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].target, null);
  assert.equal(jobs[0].size, null);
});

test("two configs watching one shop ask its provider the same thing", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  const dated = (over) => ({
    provider: "tablecheck",
    shop: "same",
    locale: "en",
    timezone: "Asia/Tokyo",
    partySize: 2,
    partySizes: [2],
    targets: [{ date: "2026-12-20" }],
    ...over,
  });
  const one = availabilityJobs([dated({ dir: "/configs/a", name: "A", filter: { meal: null }, booking: { enabled: false } })], now);
  const two = availabilityJobs(
    [
      dated({
        dir: "/configs/b",
        name: "B",
        partySizes: [2, 4],
        filter: { meal: ["dinner"], maxPrice: 9000 },
        booking: { enabled: true, courseId: "c1" },
        targets: [{ date: "2026-12-20" }, { date: "2026-12-21" }],
      }),
    ],
    now,
  );
  assert.deepEqual(two[0].request, one[0].request);
  assert.deepEqual(one[0].request, { provider: "tablecheck", shop: "same", locale: "en", timezone: "Asia/Tokyo", partySize: 2 });
  assert.equal(two[1].request.partySize, 4);

  const offers = availabilityJobs(
    [
      { ...area, dir: "/configs/a" },
      { ...area, dir: "/configs/b", name: "Other", partySizes: [1], filter: { maxPrice: 50 } },
    ],
    now,
  );
  assert.deepEqual(offers[1].request, offers[0].request);
  assert.equal(offers[0].request.partySize, undefined);
});

test("a rolling shop beside a dateless one is expanded once per cycle", () => {
  const rolling = {
    provider: "dishcult",
    shop: "demo",
    partySizes: [2],
    timezone: "Europe/Prague",
    targets: [{ days: 2, after: "18:00" }],
  };
  // 13:00 in Prague on the 10th: the window holds that day and the next.
  const jobs = availabilityJobs([rolling, area], Date.parse("2026-12-10T12:00:00Z"));
  const dated = jobs.filter((job) => job.target);
  assert.deepEqual(
    dated.map((job) => job.target),
    [
      { date: "2026-12-10", after: "18:00" },
      { date: "2026-12-11", after: "18:00" },
    ],
  );
  // Gating reads the same expanded dates the requests were planned from.
  assert.ok(dated.every((job) => job.shop.targets === dated[0].shop.targets));
  assert.equal(dated[0].shop.targets.length, 2);
  assert.equal(jobs.length, 3);
});

test("a partial offer scan alerts what it saw but forgets nothing and is never the first baseline", () => {
  const state = memoryState();
  const partial = (scan) => ({ ...scan, coverage: "partial" });
  const other = "area|2026-12-12|p2|17:00 - 18:00";
  assert.deepEqual(observeScan(state, partial(offerScan(3))), []);
  assert.equal(state.getValue("area|baseline"), undefined, "a partial first scan is no baseline");

  observeScan(state, { ...offerScan(3), items: [], values: { "area|2026-12-12|p1|17:00 - 18:00": 3, [other]: 1 } });
  // p2 skipped by a listing that changed while it was read: it is not forgotten, so it never alerts as new.
  const seen = observeScan(state, partial(offerScan(4)));
  assert.deepEqual(
    seen.map((item) => item.change),
    ["restock"],
  );
  assert.equal(state.getValue(other), 1);
  assert.deepEqual(
    observeScan(state, { ...offerScan(4), items: [{ kind: "offer", stateKey: other, name: "Bag", stock: 1 }], values: { [other]: 1 } }),
    [],
  );
});
