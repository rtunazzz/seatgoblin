// Slot gating: what counts as a match, and which slot may trigger checkout.
// The watcher and its tests share these so the money path is exercised without
// spawning a child process.
import { inWindow } from "./time.mjs";
import { PROVIDERS } from "./providers.mjs";

/** A dated slot, as opposed to a dateless observation such as an offer. */
export const isSlot = (item) => (item.kind || "slot") === "slot";

/** `provider:shop`: one configured shop, whichever providers share its id. */
export const shopId = (shop) => `${shop.provider}:${shop.shop}`;

/**
 * The alert identity of one party size at one slot, `provider:shop|date|time|party`,
 * so two platforms sharing a shop id never suppress each other's alerts.
 */
export function slotKey(shop, date, seconds, mode, party, epoch) {
  return `${shopId(shop)}|${date}|${seconds}|${party}${mode ? `|${mode}` : ""}${epoch === undefined ? "" : `|${epoch}`}`;
}

/** The same seating of the same shop, whatever the party size. */
export function sameSeating(a, b) {
  return a.shop.provider === b.shop.provider &&
    a.shop.shop === b.shop.shop &&
    a.date === b.date &&
    a.seconds === b.seconds &&
    (a.mode || null) === (b.mode || null) &&
    a.epoch === b.epoch;
}

// Merge party sizes only for the same shop's instant, offer, and checkout eligibility.
export function mergePartySlots(found) {
  const merged = new Map();
  for (const slot of found) {
    const id = JSON.stringify([
      slot.shop.provider, slot.shop.shop, slot.date, slot.seconds, slot.mode || null, slot.epoch,
      slot.offerKey || null, slot.bookingSupported === false,
    ]);
    const same = merged.get(id);
    if (!same) {
      merged.set(id, { ...slot, keys: [...slot.keys], parties: [...slot.parties] });
      continue;
    }
    same.keys.push(slot.key);
    same.parties.push(slot.party);
    same.attempted ||= slot.attempted;
    same.bookingBlocked ||= slot.bookingBlocked;
    same.unknown ||= slot.unknown;
    same.reopenedKeys = [...same.reopenedKeys, ...slot.reopenedKeys];
    if (slot.party < same.party) {
      same.party = slot.party;
      same.key = slot.key;
    }
  }
  return [...merged.values()];
}

export function slotIdentity(shop, date, seconds, mode, epoch) {
  return { provider: shop.provider, shop: shop.shop, date, seconds, mode: mode || null, ...(epoch !== undefined && { epoch }) };
}

export function wanted(shop, date, seconds) {
  const target = shop.targets.find((t) => t.date === date);
  return Boolean(target) && inWindow(target, seconds);
}

/**
 * A provider answer as `shop` reads it. The answer is the same for every config
 * that asks; one whose meal filter or course runs into a limit the answer names
 * finds it unsupported, with that limit as its diagnostic.
 */
export function shopAnswer(shop, answer) {
  const limits = [shop.filter?.meal?.length && answer.limits?.meal, shop.booking?.courseId && answer.limits?.course].filter(Boolean);
  if (!limits.length) return answer;
  const { coverageDetail, ...rest } = answer;
  return { ...rest, status: "unsupported", slots: [], coverage: "unknown", diagnostics: [...limits, ...(answer.diagnostics ?? [])] };
}

/** Filters a slot must pass before it is worth an alert. */
export function passesFilters(shop, slot, now) {
  const f = shop.filter || {};
  if (f.waitlist === false && slot.mode === "waitlist") return false;
  if (f.meal && !(slot.meal && f.meal.includes(String(slot.meal).toLowerCase()))) return false;
  if (f.minNoticeHours && slot.epoch * 1000 < now + f.minNoticeHours * 3_600_000) return false;
  if (f.maxPrice != null && slot.price != null && slot.price > f.maxPrice) return false;
  return true;
}

export function bookingEnabled(shop, env = process.env) {
  return !!PROVIDERS[shop.provider].booking && (shop.booking.enabled || env.AUTO_BOOK === "1");
}

export function bookingPay(shop, env = process.env) {
  return shop.booking.pay || env.AUTO_PAY === "1";
}

/** What checkout does for `shop`: "off", "hold" (stops before paying) or "pay". */
export function checkoutMode(shop, env = process.env) {
  return !bookingEnabled(shop, env) ? "off" : bookingPay(shop, env) ? "pay" : "hold";
}

/** The first slot allowed to attempt checkout: a supported, unblocked slot and provider, not a waitlist. */
export function pickBookingSlot(found, env = process.env) {
  return found.find(
    (item) => isSlot(item) && !item.bookingBlocked && bookingEnabled(item.shop, env) && item.bookingSupported !== false && item.mode !== "waitlist",
  ) || null;
}