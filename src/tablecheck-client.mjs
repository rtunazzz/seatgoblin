// TableCheck legacy timetable client: shop parsing, page URLs, and the weekly
// timetable. Shared by the provider, the catalogue, checkout and discover.
import { readJson, USER_AGENT, XHR_ACCEPT } from "./http.mjs";
import { record } from "./operations-contract.mjs";
import { localParts } from "./time.mjs";

const SHOP_URL = /^https?:\/\/(?:www\.)?tablecheck\.com\/(?:([a-z]{2}(?:-[a-z]{2})?)\/)?shops\/([a-z0-9][a-z0-9-]*)(?:[/?#]|$)/i;
const HUB_URL = /^https?:\/\/(?:www\.)?tablecheck\.com\/(?:([a-z]{2}(?:-[a-z]{2})?)\/)?([a-z0-9][a-z0-9-]*)\/reserve\/landing\/?(?:[?#].*)?$/i;

export function parseShop(raw) {
  if (!raw.shop || typeof raw.shop !== "string") throw new Error("shop is required (the TableCheck slug or shop URL)");
  const fromUrl = SHOP_URL.exec(raw.shop.trim()) || HUB_URL.exec(raw.shop.trim());
  if (fromUrl) return { shop: fromUrl[2].toLowerCase(), locale: fromUrl[1]?.toLowerCase() };
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(raw.shop.trim())) {
    throw new Error(`shop "${raw.shop}" is not a TableCheck slug or tablecheck.com shop URL`);
  }
  return { shop: raw.shop.trim().toLowerCase() };
}

/** The legacy reserve page of a slug. */
export function reserveUrl(shop, locale = "en") {
  return `https://www.tablecheck.com/${locale}/shops/${shop}/reserve`;
}

export function menuItemsUrl(shop, locale, date, partySize) {
  const qs = new URLSearchParams({ num_people: String(partySize), date, duration: "", service_category_id: "" });
  return `https://www.tablecheck.com/${locale}/shops/${shop}/menu_items?${qs}`;
}

export function timetableUrl(shop, locale, date, partySize) {
  const qs = new URLSearchParams({
    "reservation[start_date]": date,
    "reservation[num_people_adult]": String(partySize),
  });
  return `https://www.tablecheck.com/${locale}/shops/${shop}/available/timetable?${qs}`;
}

/**
 * Fetch the weekly timetable containing `date`.
 * Returns { status, slots } where slots is keyed "YYYY-MM-DD" -> { <epoch>: slot }.
 * `status: "disabled"` means online booking is off for that shop/party size.
 */
export async function fetchTimetable({ shop, locale, date, partySize, timeoutMs = 20000 }) {
  const res = await fetch(timetableUrl(shop, locale, date, partySize), {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: XHR_ACCEPT,
      "X-Requested-With": "XMLHttpRequest",
      Referer: reserveUrl(shop, locale),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await readJson(res, "TableCheck timetable");
  if (body?.status === "disabled") return { status: "disabled", slots: {} };
  if (!record(body?.data?.slots)) throw new Error("unexpected timetable payload");
  return { status: "ok", slots: body.data.slots };
}

/**
 * Every `available: true` slot (not request-only) for one date. An entry that
 * cannot be read may be a seat, so it fails the poll rather than reading as an
 * empty day; a date the timetable does not list has no seats.
 */
export function openSlots(slots, date, { timezone = "Asia/Tokyo", now = Date.now() } = {}) {
  if (!Object.hasOwn(slots, date)) return [];
  const day = slots[date];
  if (!record(day)) throw new Error("unexpected timetable payload");
  for (const [epoch, slot] of Object.entries(day)) {
    if (!record(slot) || typeof slot.available !== "boolean") throw new Error("unexpected timetable payload");
    if (!slot.available) continue;
    if (!/^\d+$/.test(epoch) || !Number.isSafeInteger(Number(epoch)) || Number(epoch) <= 0 ||
        !Number.isInteger(slot.seconds) || slot.seconds < 0 || slot.seconds >= 86_400 ||
        (slot.meal != null && typeof slot.meal !== "string")) {
      throw new Error("unexpected timetable payload");
    }
    let local;
    try {
      local = localParts(Number(epoch) * 1000, timezone);
    } catch {
      throw new Error("unexpected timetable payload");
    }
    // A positive must name this requested wall time in the shop's timezone.
    // Both instants of a repeated DST wall time satisfy this same comparison.
    if (Number(epoch) * 1000 <= now || local.date !== date || local.seconds !== slot.seconds) {
      throw new Error("unexpected timetable payload");
    }
  }
  return Object.entries(day)
    .filter(([, slot]) => slot.available)
    .map(([epoch, slot]) => ({
      epoch: Number(epoch),
      seconds: slot.seconds,
      meal: slot.meal || null,
    }))
    .sort((a, b) => a.epoch - b.epoch);
}
