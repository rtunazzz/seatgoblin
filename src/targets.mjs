// Date targets: what a `targets[]` entry may look like, and the concrete
// dates it stands for on a given day. Providers are always handed the
// expanded `{ date, after, before }` form.
import { addDays } from "./time.mjs";

// One selector may not stand for more dates than a year has.
export const MAX_TARGET_DATES = 366;
// Nor may a shop make more checks per cycle than that, a check being one date
// for one party size. It binds what the entries add up to, not each alone: a
// year-long window with twenty party sizes would be thousands of requests.
export const MAX_SHOP_CHECKS = MAX_TARGET_DATES;

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar day: 2024-02-29 yes, 2026-02-29 no. */
export function isCalendarDate(value) {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  // A day past the end of a month rolls over instead of failing to parse.
  const day = new Date(`${value}T00:00:00Z`);
  try {
    return day.toISOString().slice(0, 10) === value;
  } catch {
    return false;
  }
}

/** Calendar days from `a` up to `b`; negative when `b` is earlier. */
export function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** The weekday name of a calendar date. */
export function weekdayOf(date) {
  return WEEKDAYS[(new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7];
}

export function isRolling(shop) {
  return shop.targets.some((t) => t.days !== undefined);
}

/**
 * The dates a shop's selectors stand for on its local `today`, sorted and
 * unique. Each date takes the window of the first selector that matches it, so
 * an exception can precede the rule it carves out of. Dates before `today` are
 * gone: a rolling window starts there and a range ends once it has passed.
 */
export function expandTargets(selectors, today) {
  const byDate = new Map();
  for (const selector of selectors) {
    const from = selector.days ? today : (selector.from ?? selector.date);
    const to = selector.days ? addDays(today, selector.days - 1) : (selector.to ?? selector.date);
    for (let date = from; date <= to; date = addDays(date, 1)) {
      if (date < today) continue;
      if (selector.weekdays && !selector.weekdays.includes(weekdayOf(date))) continue;
      if (!byDate.has(date)) byDate.set(date, selector);
    }
  }
  return [...byDate.keys()].sort().map((date) => {
    const { after, before } = byDate.get(date);
    return { date, ...(after !== undefined && { after }), ...(before !== undefined && { before }) };
  });
}
