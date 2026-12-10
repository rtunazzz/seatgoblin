import test from "node:test";
import assert from "node:assert/strict";
import { slotKey, mergePartySlots, wanted, passesFilters, bookingEnabled, bookingPay, pickBookingSlot } from "../src/gate.mjs";

const shop = (over = {}) => ({
  provider: "tablecheck",
  booking: { enabled: false, pay: false },
  targets: [{ date: "2026-12-20" }],
  ...over,
});

const slot = (over = {}) => ({ key: "k", shop: shop(), date: "2026-12-20", epoch: 1, seconds: 36_000, ...over });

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

test("slotKey separates a waitlist from an instant seat and a party size from another", () => {
  assert.equal(slotKey("s", "2026-12-20", 36_000, null, 2), "s|2026-12-20|36000|2");
  assert.notEqual(slotKey("s", "2026-12-20", 36_000, null, 2), slotKey("s", "2026-12-20", 36_000, "waitlist", 2));
  assert.notEqual(slotKey("s", "2026-12-20", 36_000, null, 2), slotKey("s", "2026-12-20", 36_000, null, 1));
  assert.notEqual(slotKey("s", "2026-11-01", 3_600, null, 2, 1), slotKey("s", "2026-11-01", 3_600, null, 2, 2));
});

test("party merging preserves legacy and hub slots across both DST-fold instants and source orders", () => {
  const on = shop({ booking: { enabled: true } });
  const first = Date.parse("2026-11-01T05:00:00.000Z") / 1000;
  const second = Date.parse("2026-11-01T06:00:00.000Z") / 1000;
  const legacy = () => ({
    ...slot({ key: "legacy-4", shop: on, date: "2026-11-01", epoch: first, seconds: 3_600 }),
    party: 4, parties: [4], keys: ["legacy-4"],
  });
  const hub = () => ({
    ...slot({ key: "hub-2", shop: on, date: "2026-11-01", epoch: second, seconds: 3_600, bookingSupported: false }),
    party: 2, parties: [2], keys: ["hub-2"],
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
    assert.equal(pickBookingSlot(merged)?.key, "legacy-4", order);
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
    assert.equal(pickBookingSlot(merged)?.key, "legacy-4", order);
  }
});

test("normal same-slot party merging is preserved for legacy and monitor-only sources", () => {
  for (const bookingSupported of [undefined, false]) {
    const make = (party) => ({
      ...slot({ key: `party-${party}`, party, bookingSupported }),
      parties: [party], keys: [`party-${party}`],
    });
    const merged = mergePartySlots([make(4), make(2)]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].key, "party-2");
    assert.equal(merged[0].party, 2);
    assert.deepEqual(merged[0].parties, [4, 2]);
    assert.deepEqual(merged[0].keys, ["party-4", "party-2"]);
  }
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
