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

/**
 * Whether two seatings (`{provider, shop, date, seconds, mode, epoch}`) are the
 * same, whatever the party size. `epoch` says how their epochs count:
 * "exact" (two instants of one clock time are different seatings) or "known"
 * (they count only when both are known).
 */
export function sameSeating(a, b, epoch) {
  return (
    a.provider === b.provider &&
    a.shop === b.shop &&
    a.date === b.date &&
    a.seconds === b.seconds &&
    (a.mode || null) === (b.mode || null) &&
    (a.epoch === b.epoch || (epoch === "known" && (a.epoch == null || b.epoch == null)))
  );
}

/**
 * Two party sizes of one seating as one alert: every key and party once, in
 * the order seen, and the smaller party, with its key, to book.
 */
export function joinParties(a, b) {
  const parties = [...new Set([...a.parties, ...b.parties])];
  return {
    ...a,
    key: b.party < a.party ? b.key : a.key,
    party: Math.min(...parties),
    keys: [...new Set([...a.keys, ...b.keys])],
    parties,
    attempted: a.attempted || b.attempted,
    bookingBlocked: a.bookingBlocked || b.bookingBlocked,
    unknown: a.unknown || b.unknown,
    reopenedKeys: [...a.reopenedKeys, ...b.reopenedKeys],
  };
}

// Merge party sizes only for the same shop's instant, offer, and checkout eligibility.
export function mergePartySlots(found) {
  const merged = new Map();
  for (const slot of found) {
    const id = JSON.stringify([
      slot.shop.provider,
      slot.shop.shop,
      slot.date,
      slot.seconds,
      slot.mode || null,
      slot.epoch,
      slot.offerKey || null,
      slot.bookingSupported === false,
    ]);
    const same = merged.get(id);
    merged.set(id, same ? joinParties(same, slot) : slot);
  }
  return [...merged.values()];
}

/** Found slots with the pending alerts: each joins the visible slot of its seating and instant, or is added. */
export function mergePendingSlots(slots, pending) {
  const merged = [...slots];
  for (const alert of pending) {
    const index = merged.findIndex((slot) => sameSeating(seatingOf(slot), seatingOf(alert), "exact"));
    if (index === -1) {
      merged.push(alert);
      continue;
    }
    // A pending party variant is the same alert, not another slot. Carry its
    // keys into the visible merge so delivery records every represented party;
    // the visible slot keeps its key.
    const joined = joinParties(merged[index], alert);
    merged[index] = { ...joined, key: merged[index].key, parties: joined.parties.sort((x, y) => x - y) };
  }
  return merged;
}

export function slotIdentity(shop, date, seconds, mode, epoch) {
  return { provider: shop.provider, shop: shop.shop, date, seconds, mode: mode || null, ...(epoch !== undefined && { epoch }) };
}

/** What an alert, and the page's opening time, names: a seating, or an offer's observation. */
export const matchId = (item) =>
  isSlot(item)
    ? JSON.stringify(slotIdentity(item.shop, item.date, item.seconds, item.mode, item.epochKey ? item.epoch : undefined))
    : item.stateKey;

/** The seating a found or pending slot names, for `sameSeating`. */
export const seatingOf = (slot) => slotIdentity(slot.shop, slot.date, slot.seconds, slot.mode, slot.epoch);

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

export function bookingEnabled(shop, env) {
  return !!PROVIDERS[shop.provider].booking && (shop.booking.enabled || env.AUTO_BOOK === "1");
}

export function bookingPay(shop, env) {
  return shop.booking.pay || env.AUTO_PAY === "1";
}

/** What checkout does for `shop`: "off", "hold" (stops before paying) or "pay". */
export function checkoutMode(shop, env) {
  return !bookingEnabled(shop, env) ? "off" : bookingPay(shop, env) ? "pay" : "hold";
}

/** The first slot allowed to attempt checkout: a supported, unblocked slot and provider, not a waitlist. */
export function pickBookingSlot(found, env) {
  return (
    found.find(
      (item) =>
        isSlot(item) &&
        !item.bookingBlocked &&
        bookingEnabled(item.shop, env) &&
        item.bookingSupported !== false &&
        item.mode !== "waitlist",
    ) || null
  );
}
