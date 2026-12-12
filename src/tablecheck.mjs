// TableCheck provider: the legacy timetable (tablecheck-client.mjs), and the v2
// hub for a shop whose timetable is disabled. Read-only; checkout lives in checkout.mjs.
import { fetchTimetable, openSlots, reserveUrl } from "./tablecheck-client.mjs";
import { createContext, fetchHubAvailability } from "./tablecheck-hub.mjs";

export { createContext };
export { parseShop } from "./tablecheck-client.mjs";
export { operations } from "./tablecheck-catalogue.mjs";

export const label = "TableCheck";
export const hosts = /(^|\.)tablecheck\.com$/i;
export const features = { meal: true };
// Checkout is book.mjs's own hold/pay flow (with 3-D Secure and --mock), not a booking adapter.
export const booking = { storefront: true };

// The reserve page is a shell with no og:image; the header photo is referenced
// from TableCheck's CDN directly.
const HEADER_IMAGE = /https:\/\/cdn\d\.tablecheck\.com\/shops\/[a-f0-9]{20,26}\/tc_header_images\/[a-z]+\/[^"'\s<>]+/i;

// A v2 shop's landing page, once availability resolved it, replaces the legacy one.
export function shopUrl(shop) {
  return shop.url || reserveUrl(shop.shop, shop.locale);
}

export function imageFrom(html) {
  return HEADER_IMAGE.exec(html)?.[0];
}

export async function availability(shop, target, { context = createContext(), now = Date.now() } = {}) {
  const result = await fetchTimetable({ shop: shop.shop, locale: shop.locale, date: target.date, partySize: shop.partySize });
  if (result.status === "disabled") return fetchHubAvailability(shop, target, { context });
  return { status: "ok", slots: openSlots(result.slots, target.date, { timezone: shop.timezone, now }) };
}
