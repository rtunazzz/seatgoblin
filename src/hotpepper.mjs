// Hot Pepper provider: the calendar client (hotpepper-client.mjs) watches
// availability; the read-only operations live in hotpepper-catalogue.mjs.
import { addDays, epochAt, fmtClock, inWindow, localParts, parseClock } from "./time.mjs";
import { expandTargets, shopTargets } from "./targets.mjs";

export {
  availability,
  createContext,
  parseCalendar,
  parseSeats,
  parseShop,
  parseTimes,
  shopUrl,
  timezone,
} from "./hotpepper-client.mjs";
export { operations } from "./hotpepper-catalogue.mjs";

export const label = "Hot Pepper";
export const hosts = /(^|\.)hotpepper\.jp$/i;
export const features = { window: true };

/**
 * Today's targets, plus yesterday's business date while one of its watched
 * after-midnight arrivals is still ahead. Dynamic times cannot be read
 * synchronously here, so they conservatively retain the whole late range.
 */
export function targets(shop, now) {
  const current = shopTargets(shop, now);
  const yesterday = addDays(localParts(now, shop.timezone).date, -1);
  const previous = expandTargets(shop.targets, yesterday).find((target) => target.date === yesterday);
  if (!previous) return current;

  const lastLate = 29 * 3600 + 59 * 60;
  const latest = shop.times.length
    ? Math.max(0, ...shop.times.map(parseClock).filter((seconds) => seconds >= 24 * 3600 && inWindow(previous, seconds)))
    : inWindow(previous, lastLate) ? lastLate : 0;
  if (!latest || epochAt(yesterday, fmtClock(latest), shop.timezone) <= now) return current;
  return [previous, ...current].sort((a, b) => a.date.localeCompare(b.date));
}
