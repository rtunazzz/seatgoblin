import test from "node:test";
import assert from "node:assert/strict";
import { slotKey, wanted, bookingEnabled, bookingPay, pickBookingSlot } from "../src/gate.mjs";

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

test("slotKey separates a waitlist from an instant seat at the same time", () => {
  assert.equal(slotKey("s", "2026-12-20", 36_000), "s|2026-12-20|36000");
  assert.notEqual(slotKey("s", "2026-12-20", 36_000), slotKey("s", "2026-12-20", 36_000, "waitlist"));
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

test("pickBookingSlot returns null when everything is a waitlist", () => {
  const a = slot({ key: "a", mode: "waitlist", shop: shop({ booking: { enabled: true } }) });
  assert.equal(pickBookingSlot([a], {}), null);
});

test("pickBookingSlot returns null when booking is off everywhere", () => {
  assert.equal(pickBookingSlot([slot({ key: "x" })], {}), null);
});