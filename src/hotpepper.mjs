// Hot Pepper Gourmet availability, anonymous and read-only. The shop's day
// calendar is read first: a date it marks closed or phone-only is skipped. The
// remaining dates cost one GET per arrival time from the course calendar widget.
// Arrival times come from the shop page's RTM select unless the config pins
// them. No account, no booking: the reserve link needs a login.
import { epochAt, parseClock } from "./time.mjs";

const BASE = "https://www.hotpepper.jp";
const CALENDAR = "/CSP/psi060/ajaxCalendar";
const STOCK = "/CSP/imrCourseCalendar/ajaxCourseFullDateStock";
const SHOP_URL = /^https:\/\/www\.hotpepper\.jp\/str(J\d{9})\/?$/;
const SHOP_ID = /^J\d{9}$/;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SPACING_MS = 1500;
const CALENDAR_TTL_MS = 60_000;
let chain = Promise.resolve();
let lastAt = 0;

function pace() {
  const run = chain.then(async () => {
    const wait = lastAt + SPACING_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
  });
  chain = run.catch(() => {});
  return run;
}

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Hot Pepper shop id or URL)");
  const value = String(raw.shop).trim();
  const id = SHOP_ID.test(value) ? value : SHOP_URL.exec(value)?.[1];
  if (!id) throw new Error(`shop "${raw.shop}" is not a Hot Pepper shop id (J + 9 digits) or URL`);

  if (!raw.course) throw new Error("course is required (the course id from the shop's course page, e.g. d04)");
  const course = String(raw.course);
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(course)) throw new Error(`course "${raw.course}" is not a course id`);

  const times = Array.isArray(raw.times) ? raw.times.map((time) => String(time)) : [];
  for (const time of times) {
    if (!CLOCK.test(time)) throw new Error(`times contains "${time}" (expected HH:MM)`);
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

/** Arrival times the shop offers, from the RTM select on its booking page. */
export function parseTimes(html) {
  const select = /id="RTM"[\s\S]*?<\/select>/.exec(html)?.[0] || "";
  const times = [...select.matchAll(/<option value="(\d{2})(\d{2})"/g)].map(([, h, m]) => `${h}:${m}`);
  return [...new Set(times)].sort();
}

const timesByShop = new Map();

async function shopTimes(shop) {
  if (shop.times.length) return shop.times;
  if (!timesByShop.has(shop.shop)) {
    timesByShop.set(
      shop.shop,
      (async () => {
        await pace();
        const res = await fetch(`${BASE}/str${shop.shop}/yoyaku/`, {
          headers: {
            "user-agent": USER_AGENT,
            accept: "text/html,application/xhtml+xml",
            "accept-language": "ja,en;q=0.8",
          },
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) throw new Error(`could not read arrival times (HTTP ${res.status}); set times explicitly`);
        const times = parseTimes(await res.text());
        if (!times.length) throw new Error("no arrival times on the shop page; set times explicitly");
        return times;
      })(),
    );
  }
  return timesByShop.get(shop.shop);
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

  if (res.status === 429) {
    const err = new Error("rate limited by Hot Pepper (429)");
    err.retryAfterMs = 600_000;
    throw err;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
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

// One calendar request per shop, party size and month a minute.
const calendars = new Map();

/** The marks for one month: day → mark. A month the answer does not title is empty. */
function monthDays(shop, month) {
  const key = `${shop.shop}|${shop.partySize}|${month}`;
  const cached = calendars.get(key);
  if (cached?.promise) return cached.promise;
  if (cached && Date.now() - cached.at < CALENDAR_TTL_MS) return Promise.resolve(cached.days);

  // The answer carries the next month too, so each month it titles is cached.
  // RTM is left empty: the mark is then the best one across all arrival times.
  const promise = get(
    CALENDAR,
    { CDT: month, RPN: String(shop.partySize), RTM: "", SP: shop.shop },
    `${BASE}/str${shop.shop}/yoyaku/`,
  )
    .then((html) => {
      const months = parseCalendar(html);
      if (!months.has(month)) months.set(month, new Map());
      const at = Date.now();
      for (const [title, days] of months) {
        calendars.set(`${shop.shop}|${shop.partySize}|${title}`, { at, days });
      }
      return months.get(month);
    })
    .catch((err) => {
      calendars.delete(key);
      throw err;
    });
  calendars.set(key, { promise });
  return promise;
}

/**
 * Seat cards, or nothing when Hot Pepper says there are no seats. An
 * unrecognised fragment throws: it must never read as "no seats".
 */
export function parseSeats(html) {
  const cards = [...html.matchAll(/<li>[\s\S]*?<\/li>/g)].map((m) => m[0]).flatMap((card) => {
    const href = /href="([^"]*\/yoyaku\/reserve\/[^"]+)"/.exec(card)?.[1];
    const seat = /class="seatTypeName">\s*([^<]+?)\s*</.exec(card)?.[1];
    return href && seat ? [{ seat, url: new URL(href, BASE).href }] : [];
  });

  if (cards.length) return cards;
  if (html.includes("seatListNotFoundTitle")) return [];
  throw new Error("unexpected seat response");
}

/**
 * Open slots for one target date. A date the day calendar marks closed or
 * phone-only is `disabled` and costs no per-time request; a date the calendar
 * does not cover is checked like any other.
 */
export async function availability(shop, target) {
  const days = await monthDays(shop, target.date.slice(0, 7).replaceAll("-", ""));
  if (CLOSED.has(days.get(target.date.slice(8)))) return { status: "disabled", slots: [] };

  const slots = [];
  for (const time of await shopTimes(shop)) {
    if (target.after && time < target.after) continue;
    if (target.before && time >= target.before) continue;

    const seats = parseSeats(
      await get(
        STOCK,
        {
          SP: shop.shop,
          RDT: target.date.replaceAll("-", ""),
          CN: shop.course,
          CB: "",
          RTM: time.replace(":", ""),
          RPN: String(shop.partySize),
        },
        `${BASE}/str${shop.shop}/course_cno${shop.course}/`,
      ),
    );
    if (!seats.length) continue;

    slots.push({
      epoch: Math.floor(epochAt(target.date, time, shop.timezone) / 1000),
      seconds: parseClock(time),
      meal: null,
      note: [...new Set(seats.map((seat) => seat.seat))].join(" · "),
      url: seats[0].url,
    });
  }
  return { status: "ok", slots };
}