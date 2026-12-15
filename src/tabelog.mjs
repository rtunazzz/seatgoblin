// Tabelog provider: the calendar client (tabelog-client.mjs) watches
// availability; the read-only catalogue lives in tabelog-catalogue.mjs.
export { availability, createContext, parseShop, shopUrl, timezone } from "./tabelog-client.mjs";
export { operations } from "./tabelog-catalogue.mjs";

export const label = "Tabelog";
export const hosts = /(^|\.)tabelog\.com$/i;
export const features = { minPollSeconds: 120, link: true };
export const signIn = "cookies";
export const alertHint = "Sign in to Tabelog to finish the booking.";

const RST_PHOTO = /class="p-main-photos__slider-image"[^>]*src="([^"]+)"/i;

// The restaurant page's first photo, for a page without a usable og:image.
export function imageFrom(html) {
  return RST_PHOTO.exec(html)?.[1];
}
