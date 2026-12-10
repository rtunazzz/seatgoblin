// Slot gating: what counts as a match, and which slot may trigger checkout.
// The watcher and its tests share these so the money path is exercised without
// spawning a child process.
import { parseClock } from "./time.mjs";
import { PROVIDERS } from "./providers.mjs";

export function slotKey(shop, date, seconds, mode, party) {
  return `${shop}|${date}|${seconds}|${party}${mode ? `|${mode}` : ""}`;
}

export function wanted(shop, date, seconds) {
  const target = shop.targets.find((t) => t.date === date);
  if (!target) return false;
  if (target.after !== undefined && seconds < parseClock(target.after)) return false;
  if (target.before !== undefined && seconds >= parseClock(target.before)) return false;
  return true;
}

/** Filters a slot must pass before it is worth an alert. */
export function passesFilters(shop, slot, now) {
  const f = shop.filter || {};
  if (f.waitlist === false && slot.mode === "waitlist") return false;
  if (f.meal && !(slot.meal && f.meal.includes(String(slot.meal).toLowerCase()))) return false;
  if (f.minNoticeHours && slot.epoch * 1000 < now + f.minNoticeHours * 3_600_000) return false;
  if (f.maxPrice !== null && f.maxPrice !== undefined && slot.price !== null && slot.price !== undefined) {
    if (slot.price > f.maxPrice) return false;
  }
  return true;
}

export function bookingEnabled(shop, env = process.env) {
  return !!PROVIDERS[shop.provider].booking && (shop.booking.enabled || env.AUTO_BOOK === "1");
}

export function bookingPay(shop, env = process.env) {
  return shop.booking.pay || env.AUTO_PAY === "1";
}

/** The first slot allowed to attempt checkout: bookable provider, not a waitlist. */
export function pickBookingSlot(found, env = process.env) {
  return found.find((item) => bookingEnabled(item.shop, env) && item.mode !== "waitlist") || null;
}