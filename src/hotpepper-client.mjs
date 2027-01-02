// Hot Pepper Gourmet availability, anonymous and read-only. The shop's day
// calendar is read first: a date it marks closed or phone-only is skipped. The
// remaining dates cost one GET per arrival time from the course calendar widget.
// Arrival times come from the shop page's RTM select unless the config pins
// them. No account, no booking: the reserve link needs a login.
import { attr, decodeEntities } from "./html.mjs";
import { checkStatus, createPacer, memoAsync, memoCycle, rateLimitError, USER_AGENT } from "./http.mjs";
import { inWindow, isCalendarDate, parseClock, slotTime } from "./time.mjs";

export const timezone = "Asia/Tokyo";

const BASE = "https://www.hotpepper.jp";
const CALENDAR = "/CSP/psi060/ajaxCalendar";
const STOCK = "/CSP/imrCourseCalendar/ajaxCourseFullDateStock";
const SHOP_URL = /^https:\/\/www\.hotpepper\.jp\/str(J\d{9})\/?$/;
const SHOP_ID = /^J\d{9}$/;

const pace = createPacer(1500);
// The floor under a 429's Retry-After.
const RATE_LIMITED_MS = 600_000;

/**
 * The shop id of a J + 9 digit id or a canonical Hot Pepper shop URL, else
 * null. Validation only: it asks for no course, so a read that needs the shop
 * alone can use it.
 */
export function parseShopId(value) {
  const text = String(value).trim();
  return SHOP_ID.test(text) ? text : (SHOP_URL.exec(text)?.[1] ?? null);
}

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Hot Pepper shop id or URL)");
  const id = parseShopId(raw.shop);
  if (!id) throw new Error(`shop "${raw.shop}" is not a Hot Pepper shop id (J + 9 digits) or URL`);

  if (!raw.course) throw new Error("course is required (the course id from the shop's course page, e.g. d04)");
  const course = String(raw.course);
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(course)) throw new Error(`course "${raw.course}" is not a course id`);

  const times = Array.isArray(raw.times) ? raw.times.map((time) => String(time)) : [];
  for (const time of times) {
    if (!arrivalClock(time)) throw new Error(`times contains "${time}" (expected HH:MM, after midnight as 24:00-29:59)`);
  }

  return {
    shop: id,
    course,
    times: [...new Set(times)].sort(),
    url: `${BASE}/str${id}/`,
  };
}

export function shopUrl(shop) {
  return shop.url;
}

/**
 * Arrival times the shop offers, from the RTM select on its booking page. A
 * time that is not a clock fails the read rather than being asked about.
 */
// Late shops write an arrival after midnight on the business day's clock
// (24:00-29:59), and the stock check takes it as that, against the same RDT.
function arrivalClock(value) {
  return /^(?:[01]\d|2\d):[0-5]\d$/.test(value);
}

export function parseTimes(html) {
  const select = /id="RTM"[\s\S]*?<\/select>/.exec(html)?.[0] || "";
  const times = [];
  for (const [tag] of select.matchAll(/<option\b[^>]*>/gi)) {
    const value = attr(tag, "value");
    if (value === "") continue;
    const time = /^\d{4}$/.test(value) ? `${value.slice(0, 2)}:${value.slice(2)}` : null;
    if (!time || !arrivalClock(time)) {
      throw new Error(`unreadable arrival time "${time ?? value ?? "(missing)"}" on the shop page; set times explicitly`);
    }
    times.push(time);
  }
  return [...new Set(times)].sort();
}

// Read once per shop and process; a failed read is asked again next time.
export const pageTimes = memoAsync(async (id) => {
  await pace();
  const res = await fetch(`${BASE}/str${id}/yoyaku/`, {
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml",
      "accept-language": "ja,en;q=0.8",
    },
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 429) throw rateLimitError("Hot Pepper", res, RATE_LIMITED_MS);
  if (!res.ok)
    throw Object.assign(new Error(`could not read arrival times (HTTP ${res.status}); set times explicitly`), { status: res.status });
  const times = parseTimes(await res.text());
  if (!times.length) throw new Error("no arrival times on the shop page; set times explicitly");
  return times;
});

function shopTimes(shop) {
  return shop.times.length ? shop.times : pageTimes(shop.shop);
}

async function get(path, params, referer) {
  await pace();
  const res = await fetch(`${BASE}${path}?${new URLSearchParams(params)}`, {
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html, */*; q=0.01",
      "accept-language": "ja,en;q=0.8",
      "x-requested-with": "XMLHttpRequest",
      referer,
    },
    signal: AbortSignal.timeout(20000),
  });

  checkStatus(res, "Hot Pepper", RATE_LIMITED_MS);
  return res.text();
}

/**
 * The mark per day, keyed by the month Hot Pepper titles the table with: a
 * month outside the booking window is answered with the current one, so the
 * requested month cannot be assumed. Days without a mark are left out. An
 * unrecognised fragment throws: it must never read as "closed".
 */
export function parseCalendar(html) {
  const months = new Map();
  for (const [, year, month, table] of html.matchAll(
    /calendarTitleDay">\s*(\d{4})年\s*(\d{1,2})月[\s\S]*?<table[^>]*>([\s\S]*?)<\/table>/g,
  )) {
    const days = new Map();
    for (const [, day, mark] of table.matchAll(/cellNumber">\s*(\d{1,2})\s*<\/p>\s*<p class="cellMark[^"]*">\s*([^<]*?)\s*</g)) {
      days.set(day.padStart(2, "0"), mark);
    }
    months.set(`${year}${month.padStart(2, "0")}`, days);
  }
  if (!months.size) throw new Error("unexpected calendar response");
  return months;
}

// 休 is the shop's day off and TEL is phone-only for the party size asked
// about; neither can hold a seat at any time. Every other mark (◎ instant,
// □ request, ×, anything unrecognised) keeps the per-time checks.
const CLOSED = new Set(["休", "TEL"]);

/**
 * Per-cycle state: one calendar request per shop, party size and month, and
 * one stock request per shop, date, course, arrival time and party size, which
 * overlapping windows of one shop would otherwise each ask.
 */
export function createContext() {
  return { calendars: new Map(), stock: memoCycle((key, params, referer) => get(STOCK, params, referer)) };
}

/** The marks for one month: day → mark. A month the answer does not title has none. */
function monthDays(shop, month, calendars) {
  const key = (title) => `${shop.shop}|${shop.partySize}|${title}`;
  if (calendars.has(key(month))) return calendars.get(key(month));

  // The answer carries the next month too, so each month it titles is kept.
  // RTM is left empty: the mark is then the best one across all arrival times.
  const promise = get(
    CALENDAR,
    { CDT: month, RPN: String(shop.partySize), RTM: "", SP: shop.shop },
    `${BASE}/str${shop.shop}/yoyaku/`,
  ).then((html) => {
    const months = parseCalendar(html);
    for (const [title, days] of months) {
      if (!calendars.has(key(title))) calendars.set(key(title), Promise.resolve(days));
    }
    // A month outside the booking window is answered with the current one, so
    // the requested month cannot be assumed to be the one titled.
    return months.get(month) ?? new Map();
  });
  // A failed read stays too: the rest of the cycle shares it, the next cycle asks again.
  calendars.set(key(month), promise);
  return promise;
}

/**
 * Seat cards of `shop`, or nothing when Hot Pepper says there are no seats.
 * Each card's link is its `reservePage`. An unrecognised fragment throws: it
 * must never read as "no seats".
 */
export function parseSeats(html, shop) {
  const cards = [...html.matchAll(/<li>[\s\S]*?<\/li>/g)]
    .map((m) => m[0])
    .flatMap((card) => {
      const href = /href="([^"]*\/yoyaku\/reserve\/[^"]+)"/.exec(card)?.[1];
      const seat = /class="seatTypeName">\s*([^<]+?)\s*</.exec(card)?.[1];
      // Decoded first, so the link-safety check sees the URL a browser would follow.
      return href && seat ? [{ seat: decodeEntities(seat), url: reservePage(new URL(decodeEntities(href), BASE), shop) }] : [];
    });

  if (cards.length) return cards;
  if (html.includes("seatListNotFoundTitle")) return [];
  throw new Error("unexpected seat response");
}

/**
 * The anonymous initial reserve page captured for a seat card. Action paths,
 * session/path tokens, credentials, queries, fragments and other hosts are
 * never passed on.
 */
function reservePage(url, shop) {
  if (url.origin !== BASE || url.username || url.password || url.search || url.hash) return null;
  const match =
    /^\/str(J\d{9})\/yoyaku\/reserve\/(\d{4})(\d{2})(\d{2})_((?:[01]\d|2\d)[0-5]\d)_rpn(?:[1-9]|1\d|20)_cno[A-Za-z0-9_-]{1,64}_rsi[1-9]\d*\/$/.exec(
      url.pathname,
    );
  if (
    !match ||
    match[1] !== shop ||
    !isCalendarDate(`${match[2]}-${match[3]}-${match[4]}`) ||
    !arrivalClock(`${match[5].slice(0, 2)}:${match[5].slice(2)}`)
  )
    return null;
  return url.href;
}

/**
 * Open slots for one target date. A date the day calendar marks closed or
 * phone-only is `disabled` and costs no per-time request. A date it has no
 * mark for (past, beyond the booking window, or a month it did not title) is
 * checked like any other, but its answer is `partial`: the calendar did not
 * vouch for the day, so an empty one is not an empty day.
 */
export async function availability(shop, target, { context = createContext(), now = Date.now() } = {}) {
  const mark = (await monthDays(shop, target.date.slice(0, 7).replaceAll("-", ""), context.calendars)).get(target.date.slice(8));
  if (CLOSED.has(mark)) return { status: "disabled", slots: [] };

  // An arrival already passed cannot be booked, so it is never asked about; a
  // date kept past midnight for its late arrivals costs no stock request once they pass.
  const times = (await shopTimes(shop)).filter(
    (time) => inWindow(target, parseClock(time)) && slotTime(target.date, time, shop.timezone).epoch * 1000 > now,
  );
  if (!times.length) return { status: "ok", coverage: "filtered", slots: [] };

  const slots = [];
  for (const time of times) {
    const params = {
      SP: shop.shop,
      RDT: target.date.replaceAll("-", ""),
      CN: shop.course,
      CB: "",
      RTM: time.replace(":", ""),
      RPN: String(shop.partySize),
    };
    const seats = parseSeats(
      await context.stock(new URLSearchParams(params).toString(), params, `${BASE}/str${shop.shop}/course_cno${shop.course}/`),
      shop.shop,
    );
    if (!seats.length) continue;

    slots.push({
      ...slotTime(target.date, time, shop.timezone),
      meal: null,
      note: [...new Set(seats.map((seat) => seat.seat))].join(" · "),
      seats,
      url: seats.find((seat) => seat.url)?.url ?? null,
    });
  }
  // Only the required course at the selected arrival times was asked about.
  if (mark === undefined) return { status: "ok", coverage: "partial", coverageDetail: "the day calendar has no mark for this date", slots };
  return { status: "ok", coverage: "filtered", slots };
}
