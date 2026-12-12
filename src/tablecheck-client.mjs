// TableCheck legacy timetable client: shop parsing, page URLs, and the weekly
// timetable. Shared by the provider, the catalogue, checkout and discover.
import { readJson, USER_AGENT, XHR_ACCEPT } from "./http.mjs";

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
  if (!body?.data?.slots || typeof body.data.slots !== "object") {
    throw new Error("unexpected timetable payload");
  }
  return { status: "ok", slots: body.data.slots };
}

/** Every `available: true` slot (not request-only) for one date. */
export function openSlots(slots, date) {
  const day = slots[date] || {};
  return Object.entries(day)
    .filter(([, slot]) => slot?.available === true)
    .map(([epoch, slot]) => ({
      epoch: Number(epoch),
      seconds: slot.seconds,
      meal: slot.meal || null,
    }))
    .sort((a, b) => a.epoch - b.epoch);
}
