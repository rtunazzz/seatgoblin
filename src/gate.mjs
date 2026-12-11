// Slot gating: what counts as a match, and which slot may trigger checkout.
// The watcher and its tests share these so the money path is exercised without
// spawning a child process.
import { parseClock } from "./time.mjs";
import { PROVIDERS } from "./providers.mjs";

/**
 * The alert identity of one party size at one slot, `provider:shop|date|time|party`,
 * so two platforms sharing a shop id never suppress each other's alerts. A
 * `shop` without a provider gives the bare `shop|…` form of state written
 * before keys carried the platform.
 */
export function slotKey(shop, date, seconds, mode, party, epoch) {
  return `${shop.provider ? `${shop.provider}:` : ""}${shop.shop}|${date}|${seconds}|${party}${mode ? `|${mode}` : ""}${epoch === undefined ? "" : `|${epoch}`}`;
}

// Merge party sizes only for the same shop's instant, offer, and checkout eligibility.
export function mergePartySlots(found) {
  const merged = [];
  for (const slot of found) {
    const same = merged.find(
      (m) =>
        m.shop.provider === slot.shop.provider &&
        m.shop.shop === slot.shop.shop &&
        m.date === slot.date &&
        m.seconds === slot.seconds &&
        m.epoch === slot.epoch &&
        (m.mode || null) === (slot.mode || null) &&
        (m.offerKey || null) === (slot.offerKey || null) &&
        (m.bookingSupported === false) === (slot.bookingSupported === false),
    );
    if (!same) {
      merged.push(slot);
      continue;
    }
    same.keys.push(slot.key);
    same.parties.push(slot.party);
    same.attempted ||= slot.attempted;
    same.bookingBlocked ||= slot.bookingBlocked;
    same.unknown ||= slot.unknown;
    if (slot.party < same.party) {
      same.party = slot.party;
      same.key = slot.key;
    }
  }
  return merged;
}

export function slotIdentity(shop, date, seconds, mode, epoch) {
  return { provider: shop.provider, shop: shop.shop, date, seconds, mode: mode || null, ...(epoch === undefined ? {} : { epoch }) };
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

/** The first slot allowed to attempt checkout: a supported, unblocked slot and provider, not a waitlist. */
export function pickBookingSlot(found, env = process.env) {
  return found.find(
    (item) => (item.kind || "slot") === "slot" && !item.bookingBlocked && bookingEnabled(item.shop, env) && item.bookingSupported !== false && item.mode !== "waitlist",
  ) || null;
}