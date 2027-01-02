// When and whether a hosted friend's alert goes: a food area's alert times, a
// pause of one watch or of everything, and the shops the friend hid. Each
// alert gets one verdict: send it now, hold it for the one summary that goes
// once alerts may come again, or drop it. docs/hosting.md owns the rules.
import { isSlot } from "./gate.mjs";
import { crowns } from "./money.mjs";
import { embed, COLORS } from "./notify.mjs";
import { linkButton, offerEnds } from "./embeds.mjs";
import { PROVIDERS } from "./providers.mjs";
import { WEEKDAYS, weekdayOf } from "./targets.mjs";
import { addDays, epochAt, fmtClock, humanDate, localParts, parseClock, validClock } from "./time.mjs";

export const DAY_NAMES = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };
// A pause "until tomorrow" ends at this time of the next day, so alerts it held never wake anyone at midnight;
// chosen before NIGHT_ENDS, the night is not over yet, and it ends that same morning.
export const TOMORROW_AT = "06:00";
const NIGHT_ENDS = "04:00";
export const LABEL_MAX = 40;

/** "a", "a and b", "a, b and c". */
export const and = (items) => items.join(", ").replace(/, ([^,]*)$/, " and $1");
/** A clock as the page shows it: 9:00, 17:30. */
const clock = (text) => text.replace(/^0(\d)/, "$1");

/** Days in words: "Mon to Fri", "Sat and Sun", "Mon to Wed and Fri", "every day". */
export function daysText(weekdays) {
  const picked = WEEKDAYS.filter((day) => !weekdays || weekdays.includes(day));
  if (picked.length === WEEKDAYS.length) return "every day";
  const runs = [];
  for (const day of picked) {
    const run = runs.at(-1);
    if (run && WEEKDAYS.indexOf(day) === WEEKDAYS.indexOf(run.at(-1)) + 1) run.push(day);
    else runs.push([day]);
  }
  return and(
    runs.flatMap((run) => (run.length > 2 ? [`${DAY_NAMES[run[0]]} to ${DAY_NAMES[run.at(-1)]}`] : run.map((day) => DAY_NAMES[day]))),
  );
}

/** An area's alert times in words: "Mon to Fri, 9:00 to 17:00". */
export const windowText = (window) => `${daysText(window.weekdays)}, ${clock(window.after)} to ${clock(window.before)}`;

/**
 * Whether `window` is a stored area's alert times: `after` before `before`
 * on one day (a window past midnight is refused), and its `weekdays` when it
 * names some.
 */
export function validWindow(window) {
  if (!window || typeof window !== "object" || Array.isArray(window)) return false;
  const { weekdays, after, before, ...rest } = window;
  if (Object.keys(rest).length || !validClock(after) || !validClock(before) || after >= before) return false;
  return (
    weekdays === undefined ||
    (Array.isArray(weekdays) &&
      weekdays.length > 0 &&
      weekdays.length < WEEKDAYS.length &&
      weekdays.every((day, i) => WEEKDAYS.includes(day) && (i === 0 || WEEKDAYS.indexOf(day) > WEEKDAYS.indexOf(weekdays[i - 1]))))
  );
}

/** Whether `paused` is a stored pause: true until resumed, or the instant it ends. */
export const validPause = (paused) =>
  paused === true ||
  (typeof paused === "string" && Number.isFinite(Date.parse(paused)) && new Date(Date.parse(paused)).toISOString() === paused);

/** Whether a pause holds at `ms`. */
export const pausedAt = (paused, ms) => paused === true || (typeof paused === "string" && Date.parse(paused) > ms);

/** A pause chosen as `choice` at `now`: "tomorrow" (TOMORROW_AT the next morning, in `timezone`), "week" or "always". */
export function pauseFor(choice, now, timezone) {
  if (choice === "always") return true;
  if (choice === "week") return new Date(now + 7 * 86_400_000).toISOString();
  if (choice === "tomorrow") {
    const { date, seconds } = localParts(now, timezone);
    return new Date(epochAt(seconds < parseClock(NIGHT_ENDS) ? date : addDays(date, 1), TOMORROW_AT, timezone)).toISOString();
  }
  return null;
}

const SHORT_DATE = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short" });

/** Until when a pause holds, in words: "until you resume", "until tomorrow, 6:00", "until Wed 23 Dec, 14:30". */
export function pauseText(paused, now, timezone) {
  if (paused === true) return "until you resume";
  const at = Date.parse(paused);
  const { date, hour, minute } = localParts(at, timezone);
  const today = localParts(now, timezone).date;
  const day =
    date === today ? "today" : date === addDays(today, 1) ? "tomorrow" : SHORT_DATE.format(new Date(`${date}T12:00:00Z`)).replace(",", "");
  return `until ${day}, ${hour}:${String(minute).padStart(2, "0")}`;
}

/** Whether alert times `window` are open at `ms`, by the clock of `timezone`. */
export function openAt(window, ms, timezone) {
  const { date, seconds } = localParts(ms, timezone);
  return (
    (!window.weekdays || window.weekdays.includes(weekdayOf(date))) &&
    seconds >= parseClock(window.after) &&
    seconds < parseClock(window.before)
  );
}

/** Whether an offer can be picked up within alert times `window` on its own pickup day. */
export function fits(offer, window) {
  const [from, to] = String(offer.pickupWindow).split(" - ");
  return (!window.weekdays || window.weekdays.includes(weekdayOf(offer.pickupDate))) && from < window.before && to > window.after;
}

/** Whether alerts of `watch` wait at `ms`: it or everything is paused, or its alert times are closed. */
export const waiting = (watch, friend, ms) =>
  pausedAt(friend.paused, ms) || pausedAt(watch.paused, ms) || Boolean(watch.window && !openAt(watch.window, ms, watch.timezone));

/**
 * The one verdict on an alert of `watch` about `items` (a table's group, or
 * one offer) at `now`: "drop" an offer of a shop `friend` hid, or one that
 * can't be picked up within the area's alert times; "hold" anything while
 * alerts wait; else "send".
 */
export function verdict(items, watch, friend, now) {
  const offers = items.filter((item) => !isSlot(item));
  if (offers.some((offer) => friend.hidden.has(offer.vendorId))) return "drop";
  if (watch.window && offers.some((offer) => !fits(offer, watch.window))) return "drop";
  return waiting(watch, friend, now) ? "hold" : "send";
}

/** A summary lists at most this many lines; the rest are counted. */
const SUMMARY_LINES = 8;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
// A name a friend or a site chose, in a description: nothing Discord, Telegram or ntfy would read as markup.
const plain = (name) =>
  String(name)
    .replace(/[*_~`|[\]<>\\]/g, "")
    .replace(/^[#>\s-]+/, "");

/**
 * The one alert that stands for `alerts`, each `{ names, items }` (the watches
 * that found them: an offer two areas found names both), all of one kind and
 * going to the same places: what is still on of what was held, with
 * a link to the friend's page at `origin` (else the site). Returns `{ embed,
 * button, expires }`.
 */
export function summaryAlert(alerts, origin) {
  const shop = alerts[0].items[0].shop;
  const food = !isSlot(alerts[0].items[0]);
  const names = [...new Set(alerts.flatMap((alert) => alert.names))];
  const several = names.length > 1;
  const lines = [];
  let count = 0;
  for (const alert of alerts) {
    const { items } = alert;
    const name = and(alert.names.map(plain));
    if (food) {
      for (const offer of items)
        lines.push(
          `${several ? `${name}: ` : ""}**${plain(offer.vendor)}** · ${crowns(offer.price)} · ${humanDate(offer.pickupDate, offer.shop.timezone)} ${offer.pickupWindow.replace(" - ", "–")}`,
        );
      count += items.length;
      continue;
    }
    const days = new Map();
    for (const slot of items) days.set(slot.date, [...(days.get(slot.date) ?? []), fmtClock(slot.seconds)]);
    for (const [date, times] of days)
      lines.push(`${several ? `**${name}** ` : ""}${humanDate(date, items[0].shop.timezone)} · ${[...new Set(times)].join(", ")}`);
    count += items.length;
  }
  const title = food
    ? several
      ? `${plural(count, "offer")} in ${names.length} areas`
      : `${plural(count, "offer")} near ${names[0]}`
    : several
      ? `${plural(count, "table")} at ${names.length} restaurants`
      : `${plural(count, "table")} at ${names[0]}`;
  const rest = lines.length - SUMMARY_LINES;
  const description = [...lines.slice(0, SUMMARY_LINES), ...(rest > 0 ? [`And ${rest} more.`] : [])].join("\n");
  const url = origin ? `${origin}/${food ? "food" : "tables"}` : PROVIDERS[shop.provider].shopUrl(shop);
  const ends = alerts.flatMap(({ items }) => items.map((item) => (food ? offerEnds(item) : item.epoch)));
  const footer = `${several ? "" : food ? `${names[0]} · ` : ""}${PROVIDERS[shop.provider].label} · ${shop.timezone} time`;
  return {
    embed: embed({ title, url, description, color: COLORS.slot, footer }),
    button: linkButton("See them", url),
    expires: ends.every(Number.isFinite) ? Math.max(...ends) : null,
  };
}

/**
 * What a friend is told of their watches `names`: that their checks keep
 * failing (`kind` "down"), that the site says their page doesn't exist
 * ("missing"), or that they work again ("back"). Linked to the friend's Food
 * or Tables page at `origin`.
 */
export function failingAlert(kind, names, food, origin) {
  const who = and(names.map(plain));
  const several = names.length > 1;
  const page = food ? "Food" : "Tables";
  const url = `${origin}/${food ? "food" : "tables"}`;
  const [title, description, color] = {
    down: [
      `Can't check ${who}`,
      `${several ? "Their sites haven't" : "Its site hasn't"} answered the last few checks, so ${food ? "an offer" : "a table"} there may come without an alert. SeatGoblin keeps trying and tells you when it works again.`,
      COLORS.warn,
    ],
    missing: [
      `${who}: page not found`,
      `The site says ${several ? "these restaurants' pages don't" : "this restaurant's page doesn't"} exist, so nothing there can be alerted. Check ${several ? "their links" : "its link"} on ${page}: stop the watch and add it again with the right one.`,
      COLORS.warn,
    ],
    back: [
      `${who} ${several ? "work" : "works"} again`,
      `${several ? "Their" : "Its"} checks are answered again, so alerts come as before.`,
      COLORS.info,
    ],
  }[kind];
  return { embed: embed({ title, url, description, color }), button: linkButton(`Open ${page}`, url) };
}
