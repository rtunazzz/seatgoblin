import test from "node:test";
import assert from "node:assert/strict";
import {
  slotKey,
  joinParties,
  mergePartySlots,
  mergePendingSlots,
  sameSeating,
  wanted,
  passesFilters,
  bookingEnabled,
  bookingPay,
  checkoutMode,
  pickBookingSlot,
} from "../src/gate.mjs";

const shop = (over = {}) => ({
  provider: "tablecheck",
  booking: { enabled: false, pay: false },
  targets: [{ date: "2026-12-20" }],
  ...over,
});

const slot = (over = {}) => ({ key: "k", shop: shop(), date: "2026-12-20", epoch: 1, seconds: 36_000, reopenedKeys: [], ...over });

test("wanted ignores a date that is not a target", () => {
  assert.equal(wanted(shop(), "2026-12-21", 36_000), false);
  assert.equal(wanted(shop(), "2026-12-20", 36_000), true);
});

test("wanted honours after and before, exclusive at before", () => {
  const s = shop({ targets: [{ date: "2026-12-20", after: "18:00", before: "21:00" }] });
  assert.equal(wanted(s, "2026-12-20", 17 * 3600 + 59 * 60), false);
  assert.equal(wanted(s, "2026-12-20", 18 * 3600), true);
  assert.equal(wanted(s, "2026-12-20", 20 * 3600 + 59 * 60), true);
  assert.equal(wanted(s, "2026-12-20", 21 * 3600), false);
});

test("slotKey separates providers, a waitlist from an instant seat, and a party size from another", () => {
  const at = (over, mode = null, party = 2, epoch) =>
    slotKey({ provider: "tablecheck", shop: "s", ...over }, "2026-12-20", 36_000, mode, party, epoch);
  assert.equal(at({}), "tablecheck:s|2026-12-20|36000|2");
  assert.notEqual(at({}), at({ provider: "dishcult" }));
  assert.notEqual(at({}), at({}, "waitlist"));
  assert.notEqual(at({}), at({}, null, 1));
  assert.notEqual(at({}, null, 2, 1), at({}, null, 2, 2));
});

test("sameSeating counts the epoch exactly or only when both seatings know it", () => {
  const seating = { provider: "tablecheck", shop: "s", date: "2026-12-20", seconds: 36_000, mode: null, epoch: 1 };
  assert.equal(sameSeating(seating, { ...seating, epoch: 2 }, "exact"), false);
  assert.equal(sameSeating(seating, { ...seating, epoch: 2 }, "known"), false);
  assert.equal(sameSeating(seating, { ...seating, epoch: undefined }, "known"), true);
  assert.equal(sameSeating(seating, { ...seating, epoch: undefined }, "exact"), false);
  assert.equal(sameSeating(seating, { ...seating, mode: undefined }, "exact"), true, "no mode is null");
  for (const other of [{ provider: "dishcult" }, { shop: "t" }, { date: "2026-12-21" }, { seconds: 36_060 }, { mode: "waitlist" }]) {
    assert.equal(sameSeating(seating, { ...seating, ...other, epoch: undefined }, "known"), false, JSON.stringify(other));
  }
});

test("joining a pending party variant keeps every key and party once and books the smallest party", () => {
  const visible = slot({
    key: "k4",
    keys: ["k4"],
    party: 4,
    parties: [4],
    attempted: false,
    bookingBlocked: false,
    unknown: false,
    reopenedKeys: ["k4"],
  });
  const pending = slot({ key: "k2", keys: ["k2", "k4"], party: 2, parties: [2, 4], attempted: true, bookingBlocked: true, unknown: true });
  const joined = joinParties(visible, pending);
  assert.deepEqual(
    [joined.key, joined.party, joined.keys, joined.parties, joined.attempted, joined.bookingBlocked, joined.unknown, joined.reopenedKeys],
    ["k2", 2, ["k4", "k2"], [4, 2], true, true, true, ["k4"]],
  );
  assert.deepEqual(visible.keys, ["k4"], "neither input changes");
});

test("a pending alert joins the visible slot of its seating and instant, which keeps its key", () => {
  const visible = slot({
    key: "k4",
    keys: ["k4"],
    party: 4,
    parties: [4],
    attempted: false,
    bookingBlocked: false,
    unknown: false,
    reopenedKeys: ["k4"],
  });
  // A pending alert names its first party, whatever the smallest.
  const pending = slot({ key: "k4", keys: ["k4", "k2"], party: 4, parties: [4, 2], attempted: true, bookingBlocked: true, unknown: true });
  const [joined] = mergePendingSlots([visible], [pending]);
  assert.deepEqual(
    [joined.key, joined.party, joined.keys, joined.parties, joined.attempted, joined.bookingBlocked, joined.unknown, joined.reopenedKeys],
    ["k4", 2, ["k4", "k2"], [2, 4], true, true, true, ["k4"]],
  );
  const smaller = mergePendingSlots([visible], [{ ...pending, key: "k2", keys: ["k2"], party: 2, parties: [2] }]);
  assert.deepEqual([smaller[0].key, smaller[0].party, smaller[0].parties], ["k4", 2, [2, 4]]);
  const other = { ...pending, epoch: 2 };
  assert.deepEqual(mergePendingSlots([visible], [other]), [visible, other], "another instant of the clock time is another slot");
});

test("party merging preserves legacy and hub slots across both DST-fold instants and source orders", () => {
  const on = shop({ booking: { enabled: true } });
  const first = Date.parse("2026-11-01T05:00:00.000Z") / 1000;
  const second = Date.parse("2026-11-01T06:00:00.000Z") / 1000;
  const legacy = () => ({
    ...slot({ key: "legacy-4", shop: on, date: "2026-11-01", epoch: first, seconds: 3_600 }),
    party: 4,
    parties: [4],
    keys: ["legacy-4"],
  });
  const hub = () => ({
    ...slot({ key: "hub-2", shop: on, date: "2026-11-01", epoch: second, seconds: 3_600, bookingSupported: false }),
    party: 2,
    parties: [2],
    keys: ["hub-2"],
  });

  for (const order of ["legacy-first", "hub-first"]) {
    const legacySlot = legacy();
    const hubSlot = hub();
    const merged = mergePartySlots(order === "legacy-first" ? [legacySlot, hubSlot] : [hubSlot, legacySlot]);
    assert.equal(merged.length, 2, order);
    const eligible = merged.find((item) => item.bookingSupported !== false);
    const monitorOnly = merged.find((item) => item.bookingSupported === false);
    assert.equal(eligible.epoch, first, order);
    assert.equal(eligible.party, 4, order);
    assert.deepEqual(eligible.parties, [4], order);
    assert.deepEqual(monitorOnly.parties, [2], order);
    assert.equal(pickBookingSlot(merged, {})?.key, "legacy-4", order);
  }
});

test("party merging never lets monitor-only evidence suppress or contaminate legacy checkout at one instant", () => {
  const on = shop({ booking: { enabled: true } });
  for (const order of ["legacy-first", "hub-first"]) {
    const legacy = { ...slot({ key: "legacy-4", shop: on }), party: 4, parties: [4], keys: ["legacy-4"] };
    const hub = { ...slot({ key: "hub-2", shop: on, bookingSupported: false }), party: 2, parties: [2], keys: ["hub-2"] };
    const merged = mergePartySlots(order === "legacy-first" ? [legacy, hub] : [hub, legacy]);
    assert.equal(merged.length, 2, order);
    assert.equal(merged.find((item) => item.bookingSupported !== false).party, 4, order);
    assert.equal(pickBookingSlot(merged, {})?.key, "legacy-4", order);
  }
});

test("normal same-slot party merging is preserved for legacy and monitor-only sources", () => {
  for (const bookingSupported of [undefined, false]) {
    const make = (party) => ({
      ...slot({ key: `party-${party}`, party, bookingSupported }),
      parties: [party],
      keys: [`party-${party}`],
    });
    const merged = mergePartySlots([make(4), make(2)]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].key, "party-2");
    assert.equal(merged[0].party, 2);
    assert.deepEqual(merged[0].parties, [4, 2]);
    assert.deepEqual(merged[0].keys, ["party-4", "party-2"]);
  }
});

test("party merging never joins two providers that share a shop id", () => {
  const make = (provider, party) => ({
    ...slot({ key: `${provider}-${party}`, shop: shop({ provider }), party, bookingSupported: false }),
    parties: [party],
    keys: [`${provider}-${party}`],
  });
  const merged = mergePartySlots([make("tablecheck", 4), make("dishcult", 2), make("dishcult", 4)]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].parties, [4]);
  assert.deepEqual(merged[1].parties, [2, 4]);
});

test("party merging keeps different Dish Cult offers separate", () => {
  const make = (party, offerKey) => ({
    ...slot({ key: `${offerKey}-${party}`, shop: shop({ provider: "dishcult" }), offerKey }),
    party,
    parties: [party],
    keys: [`${offerKey}-${party}`],
  });
  const merged = mergePartySlots([make(2, "standard"), make(4, "promotion:7"), make(4, "standard")]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.find((item) => item.offerKey === "standard").parties, [2, 4]);
  assert.deepEqual(merged.find((item) => item.offerKey === "promotion:7").parties, [4]);
});

test("party merging retains a later party's reopening and only its evidence keys", () => {
  const make = (party, reopened) =>
    slot({ key: `party-${party}`, keys: [`party-${party}`], party, parties: [party], reopenedKeys: reopened ? [`party-${party}`] : [] });
  const merged = mergePartySlots([make(2, false), make(1, true)]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].party, 1);
  assert.deepEqual(merged[0].keys, ["party-2", "party-1"]);
  assert.deepEqual(merged[0].reopenedKeys, ["party-1"]);
});

test("booking is off unless the shop enables it or AUTO_BOOK is set", () => {
  assert.equal(bookingEnabled(shop(), {}), false);
  assert.equal(bookingEnabled(shop({ booking: { enabled: true } }), {}), true);
  assert.equal(bookingEnabled(shop(), { AUTO_BOOK: "1" }), true);
});

test("a provider with no booking hook never books", () => {
  assert.equal(bookingEnabled({ provider: "tabelog", booking: { enabled: true } }, { AUTO_BOOK: "1" }), false);
  assert.equal(bookingEnabled({ provider: "hotpepper", booking: { enabled: true } }, { AUTO_BOOK: "1" }), false);
});

test("payment requires the shop flag or AUTO_PAY", () => {
  assert.equal(bookingPay(shop(), {}), false);
  assert.equal(bookingPay(shop({ booking: { enabled: true, pay: true } }), {}), true);
  assert.equal(bookingPay(shop(), { AUTO_PAY: "1" }), true);
});

test("checkoutMode is off, hold or pay as the gate decides, env included", () => {
  assert.equal(checkoutMode(shop(), {}), "off");
  assert.equal(checkoutMode(shop(), { AUTO_PAY: "1" }), "off", "paying needs checkout on");
  assert.equal(checkoutMode(shop(), { AUTO_BOOK: "1" }), "hold");
  assert.equal(checkoutMode(shop(), { AUTO_BOOK: "1", AUTO_PAY: "1" }), "pay");
  assert.equal(checkoutMode({ provider: "tabelog", booking: { enabled: true, pay: true } }, {}), "off");
});

test("pickBookingSlot skips waitlist seats", () => {
  const on = shop({ booking: { enabled: true } });
  const waitlist = slot({ key: "w", mode: "waitlist", shop: on });
  const instant = slot({ key: "i", shop: on });
  assert.equal(pickBookingSlot([waitlist, instant], {})?.key, "i");
});

test("pickBookingSlot takes the first bookable slot, not merely the first slot", () => {
  const off = slot({ key: "off", shop: shop({ booking: { enabled: false } }) });
  const instant = slot({ key: "on", shop: shop({ booking: { enabled: true } }) });
  const waitlist = slot({ key: "w", mode: "waitlist", shop: shop({ booking: { enabled: true } }) });
  assert.equal(pickBookingSlot([off, waitlist, instant], {})?.key, "on");
});

test("offers never enter checkout even when AUTO_BOOK is global", () => {
  const on = shop({ booking: { enabled: true } });
  assert.equal(pickBookingSlot([{ ...slot({ key: "offer", shop: on }), kind: "offer" }], { AUTO_BOOK: "1" }), null);
});

test("pickBookingSlot skips monitoring-only v2 hub slots but retains legacy checkout", () => {
  const on = shop({ booking: { enabled: true } });
  const hub = slot({ key: "hub", shop: on, bookingSupported: false });
  const legacy = slot({ key: "legacy", shop: on });
  assert.equal(pickBookingSlot([hub], {}), null);
  assert.equal(pickBookingSlot([hub, legacy], {})?.key, "legacy");
});

test("pickBookingSlot returns null when everything is a waitlist", () => {
  const a = slot({ key: "a", mode: "waitlist", shop: shop({ booking: { enabled: true } }) });
  assert.equal(pickBookingSlot([a], {}), null);
});

test("pickBookingSlot returns null when booking is off everywhere", () => {
  assert.equal(pickBookingSlot([slot({ key: "x" })], {}), null);
});

test("pickBookingSlot uses booking blocking separately from attempt presentation", () => {
  const on = shop({ booking: { enabled: true } });
  const blocked = slot({ key: "blocked", bookingBlocked: true, attempted: false, shop: on });
  const fresh = slot({ key: "fresh", shop: on });
  assert.equal(pickBookingSlot([blocked, fresh], {})?.key, "fresh");
  assert.equal(pickBookingSlot([blocked], {}), null);
});

test("filters drop waitlists, meals, late notice, and expensive courses", () => {
  const now = 1_000_000;
  const base = { epoch: now / 1000 + 86_400, seconds: 70_200, mode: "instant", meal: "dinner", price: 9000 };
  const shop = (filter) => ({ filter });

  assert.equal(passesFilters(shop({ waitlist: true }), { ...base, mode: "waitlist" }, now), true);
  assert.equal(passesFilters(shop({ waitlist: false }), { ...base, mode: "waitlist" }, now), false);

  assert.equal(passesFilters(shop({ meal: ["dinner"] }), base, now), true);
  assert.equal(passesFilters(shop({ meal: ["lunch"] }), base, now), false);
  assert.equal(passesFilters(shop({ meal: ["lunch"] }), { ...base, meal: null }, now), false);

  assert.equal(passesFilters(shop({ minNoticeHours: 12 }), base, now), true);
  assert.equal(passesFilters(shop({ minNoticeHours: 48 }), base, now), false);

  assert.equal(passesFilters(shop({ maxPrice: 9000 }), base, now), true);
  assert.equal(passesFilters(shop({ maxPrice: 5000 }), base, now), false);
  assert.equal(passesFilters(shop({ maxPrice: 5000 }), { ...base, price: null }, now), true);
});
