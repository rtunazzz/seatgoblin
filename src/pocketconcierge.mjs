// Pocket Concierge availability: anonymous GraphQL sessions for one venue and
// date. Catalogue reads live in pocketconcierge-catalogue.mjs and the signed-in
// booking flow in pocketconcierge-booking.mjs. No browser.
import { dateSeats, graphql, projectSeats, RESTAURANT, SLOTS_QUERY } from "./pocketconcierge-client.mjs";
import { memoCycle } from "./http.mjs";

export { booking } from "./pocketconcierge-booking.mjs";
export { operations } from "./pocketconcierge-catalogue.mjs";

export const label = "Pocket Concierge";
export const hosts = /(^|\.)pocket-concierge\.jp$/i;
export const features = { meal: true, price: true, link: true };
export const currency = "JPY";
export const reservationsUrl = "https://www.pocket-concierge.jp/mypage/reservations";
export const signIn = "credentials";
export const envPrefix = "PC";
export { timezone } from "./pocketconcierge-client.mjs";

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Pocket Concierge restaurant URL or id)");
  const value = String(raw.shop).trim();
  const id = /^\d+$/.test(value) ? value : RESTAURANT.exec(value)?.[1];
  if (!id) throw new Error(`shop "${raw.shop}" is not a Pocket Concierge restaurant URL or id`);
  return {
    shop: id,
    url: `https://www.pocket-concierge.jp/restaurants/${id}`,
    ...(raw.course && { course: String(raw.course) }),
  };
}

export function shopUrl(shop) {
  return shop.url;
}

/** Map sessions to slots; the course filter is optional, the party filter is not. */
export function availabilitySlots(sessions, { partySize, course, url, date }) {
  return projectSeats(dateSeats(sessions, date), { partySize, course, url });
}

/** Per-cycle state: one sessions request per venue and date, shared by every party size. */
export function createContext() {
  return memoCycle((key, shop, date) => sessionsFor(shop, date));
}

async function sessionsFor(shop, date) {
  const sessions = (await graphql(SLOTS_QUERY, { id: shop.shop, date }))?.availabilitySearch;
  if (!Array.isArray(sessions)) throw new Error("unexpected availability payload");
  return sessions;
}

export async function availability(shop, target, { context = createContext() } = {}) {
  const sessions = await context(`${shop.shop}|${target.date}`, shop, target.date);
  return {
    status: "ok",
    // One course says nothing about seats on the restaurant's others.
    ...(shop.course && { coverage: "filtered" }),
    slots: availabilitySlots(sessions, {
      date: target.date,
      partySize: shop.partySize,
      course: shop.course,
      url: shop.url,
    }),
  };
}
