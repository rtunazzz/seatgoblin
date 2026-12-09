// Hot Pepper Gourmet availability. One anonymous GET per (date, time) from the
// course calendar widget. Arrival times come from the shop page's RTM select
// unless the config pins them. No account, no booking: the reserve link needs a login.
import { epochAt, parseClock } from "./time.mjs";

const BASE = "https://www.hotpepper.jp";
const STOCK = "/CSP/imrCourseCalendar/ajaxCourseFullDateStock";
const SHOP_URL = /^https:\/\/www\.hotpepper\.jp\/str(J\d{9})\/?$/;
const SHOP_ID = /^J\d{9}$/;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const SPACING_MS = 1500;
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

function stockUrl(shop, date, time) {
  const params = new URLSearchParams({
    SP: shop.shop,
    RDT: date.replaceAll("-", ""),
    CN: shop.course,
    CB: "",
    RTM: time.replace(":", ""),
    RPN: String(shop.partySize),
  });
  return `${BASE}${STOCK}?${params}`;
}

async function fetchStock(shop, date, time) {
  await pace();
  const res = await fetch(stockUrl(shop, date, time), {
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html, */*; q=0.01",
      "accept-language": "ja,en;q=0.8",
      "x-requested-with": "XMLHttpRequest",
      referer: `${BASE}/str${shop.shop}/course_cno${shop.course}/`,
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

export async function availability(shop, target) {
  const slots = [];
  for (const time of await shopTimes(shop)) {
    if (target.after && time < target.after) continue;
    if (target.before && time >= target.before) continue;

    const seats = parseSeats(await fetchStock(shop, target.date, time));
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