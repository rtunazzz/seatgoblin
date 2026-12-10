// Tabelog calendar client. Anonymous and read-only: never signs in, never books.
// The booking flow needs a signed-in account, so this only watches availability.
import { loadSession } from "./auth.mjs";
import { USER_AGENT } from "./tablecheck.mjs";
import { epochAt, parseClock } from "./time.mjs";

const ORIGIN = "https://tabelog.com";
// The bare Japanese path serves the date list but refuses find_vacancy to
// anonymous clients; the locale-prefixed paths serve both for the same rst_id.
const API = `${ORIGIN}/en/booking/calendar`;
const JA_API = `${ORIGIN}/booking/calendar`;
const SHOP_PATH = /^\/(?:(?:en|cn|tw|kr|th)\/)?([a-z]+)\/A\d{4}\/A\d{6}\/(\d{4,9})\/?$/;
const JSON_ACCEPT = "application/json, text/javascript, */*; q=0.01";
const HTML_ACCEPT = "text/html, application/xhtml+xml; q=0.9, */*; q=0.5";

// Cloudflare refusals arrive fast and without Retry-After; these hints feed the
// watcher's existing exponential backoff.
const BLOCKED_MS = 900_000;
const RATE_LIMITED_MS = 600_000;

// Requests are serialized and spaced; a burst from one process is what gets
// refused, not the individual request.
const SPACING_MS = 1500;
const CALENDAR_TTL_MS = 60_000;

// 1 = few seats left, 2 = available. 0/3/4 mean nothing is bookable online.
const BOOKABLE = new Set([1, 2]);

/**
 * Accept any Tabelog restaurant page and return its canonical URL plus the
 * numeric restaurant id used by the booking API.
 */
export function parseShopUrl(input) {
  if (typeof input !== "string" || !input.trim()) {
    throw new Error("a Tabelog restaurant URL is required (https://tabelog.com/en/<area>/A######/<id>/)");
  }
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error(`"${input}" is not a Tabelog restaurant URL`);
  }
  if (url.hostname !== "tabelog.com" && url.hostname !== "www.tabelog.com") {
    throw new Error(`"${input}" is not a tabelog.com URL`);
  }
  const match = SHOP_PATH.exec(url.pathname);
  if (!match) {
    throw new Error(`"${input}" is not a restaurant page (expected a URL ending in /A######/<id>/)`);
  }
  const path = url.pathname.replace(/^\/(?:en|cn|tw|kr|th)\//, "/en/");
  return {
    url: `${ORIGIN}${(path.startsWith("/en/") ? path : `/en${path}`).replace(/\/?$/, "/")}`,
    rstId: match[2],
  };
}

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Tabelog restaurant URL)");
  const { url, rstId } = parseShopUrl(raw.shop);
  return { shop: rstId, rstId, url };
}

export function shopUrl(shop) {
  return shop.url;
}

const jar = new Map();
const calendars = new Map();
let chain = Promise.resolve();
let lastAt = 0;

// A saved session is optional: availability is served anonymously. When one
// exists its cookies ride along, and a 403 drops them for the rest of the run
// rather than letting a stale session hide seats that anonymous access shows.
const savedByDir = new Map();
const rejected = new Set();
const prepared = new Set();

function savedCookies(dir) {
  if (!dir || rejected.has(dir)) return null;
  if (!savedByDir.has(dir)) {
    const cookies = loadSession(dir, "tabelog")?.cookies;
    savedByDir.set(dir, cookies && typeof cookies === "object" ? cookies : null);
  }
  return savedByDir.get(dir);
}

function resetJar(shop) {
  jar.clear();
  const saved = savedCookies(shop.dir);
  if (saved) for (const [name, value] of Object.entries(saved)) jar.set(name, value);
}

/** Seed the saved session once per run; warmups keep whatever Cloudflare sets. */
function prepare(shop) {
  if (!shop.dir || prepared.has(shop.dir)) return;
  prepared.add(shop.dir);
  resetJar(shop);
}

function pace() {
  const run = chain.then(async () => {
    const wait = lastAt + SPACING_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
  });
  chain = run.catch(() => {});
  return run;
}

export function mergeCookies(target, list) {
  for (const raw of list) {
    const pair = String(raw).split(";")[0];
    const at = pair.indexOf("=");
    if (at > 0) target.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  return target;
}

function absorb(res) {
  const list =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : (res.headers.get("set-cookie") || "").split(", ").filter(Boolean);
  mergeCookies(jar, list);
}

async function request(url, { referer, accept }) {
  await pace();
  const headers = {
    "User-Agent": USER_AGENT,
    Accept: accept,
    "Accept-Language": "en,ja;q=0.9",
  };
  if (jar.size) headers.Cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  if (referer) headers.Referer = referer;
  if (accept === JSON_ACCEPT) headers["X-Requested-With"] = "XMLHttpRequest";

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  absorb(res);
  return res;
}

function failure(message, retryAfterMs) {
  const err = new Error(message);
  if (retryAfterMs) err.retryAfterMs = retryAfterMs;
  return err;
}

async function getJson(url, referer) {
  const res = await request(url, { accept: JSON_ACCEPT, referer });
  if (res.status === 403) throw Object.assign(failure("blocked by Tabelog (403)", BLOCKED_MS), { blocked: true });
  if (res.status === 429) throw failure("rate limited by Tabelog (429)", RATE_LIMITED_MS);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("unexpected non-JSON response");
  }
}

/** Load the restaurant page once to pick up the session cookies Cloudflare expects. */
async function warm(shop) {
  resetJar(shop);
  const res = await request(shop.url, { accept: HTML_ACCEPT });
  await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} while opening the restaurant page`);
}

async function withWarmup(shop, run, { dropOnBlock = true } = {}) {
  try {
    return await run();
  } catch (err) {
    if (!err.blocked) throw err;
    await warm(shop);
    try {
      return await run();
    } catch (again) {
      if (!dropOnBlock || !again.blocked || !savedCookies(shop.dir)) throw again;
      rejected.add(shop.dir);
      await warm(shop);
      return run();
    }
  }
}

/** The union of two date maps; a date is bookable when either path says so. */
export function mergeCalendars(primary, secondary) {
  const days = new Map(primary);
  for (const [date, status] of secondary) {
    const current = days.get(date);
    if (current === undefined || (!BOOKABLE.has(current) && BOOKABLE.has(status))) days.set(date, status);
  }
  return days;
}

export function mapCalendar(list) {
  const days = new Map();
  for (const day of list) {
    if (!Number.isInteger(day?.year) || !Number.isInteger(day?.month) || !Number.isInteger(day?.day)) continue;
    const date = `${day.year}-${String(day.month).padStart(2, "0")}-${String(day.day).padStart(2, "0")}`;
    days.set(date, day.available);
  }
  return days;
}

// One calendar request per shop per minute; all target dates read from it.
function calendar(shop) {
  prepare(shop);
  const cached = calendars.get(shop.rstId);
  if (cached?.promise) return cached.promise;
  if (cached && Date.now() - cached.at < CALENDAR_TTL_MS) return Promise.resolve({ days: cached.days, jaDays: cached.jaDays });

  const promise = withWarmup(shop, async () => {
    // The English calendar can mark a date unbookable while the Japanese one
    // still lists seats, so read both and take the union. The vacancy call
    // stays on the English path, which serves times anonymously.
    const paths = [API, JA_API].map(async (base) => {
      const body = await getJson(`${base}/initial_vacancy?rst_id=${shop.rstId}`, shop.url);
      const list = body?.date_with_status?.dateList ?? body?.list;
      if (!Array.isArray(list)) throw new Error("unexpected calendar payload");
      return mapCalendar(list);
    });
    const [en, ja] = await Promise.allSettled(paths);
    if (en.status === "rejected" && ja.status === "rejected") throw en.reason;
    const enDays = en.status === "fulfilled" ? en.value : null;
    const jaDays = ja.status === "fulfilled" ? ja.value : null;
    const days = enDays && jaDays ? mergeCalendars(enDays, jaDays) : enDays || jaDays;
    return { days, jaDays };
  }).then(
    (result) => {
      calendars.set(shop.rstId, { at: Date.now(), ...result });
      return result;
    },
    (err) => {
      calendars.delete(shop.rstId);
      throw err;
    },
  );

  calendars.set(shop.rstId, { promise });
  return promise;
}

export function vacancySlots(body, date, partySize, timezone) {
  // The response echoes the request; a mismatch means we cannot trust the slots.
  if (!body || typeof body.selection !== "object" || Array.isArray(body.selection) || body.members !== partySize) {
    throw new Error("unexpected vacancy payload");
  }

  return Object.values(body.selection)
    .filter((slot) => typeof slot?.time === "string" && /^\d{1,2}:\d{2}$/.test(slot.time))
    .map((slot) => {
      const time = slot.time.padStart(5, "0");
      return {
        epoch: Math.floor(epochAt(date, time, timezone) / 1000),
        seconds: parseClock(time),
        meal: null,
        url: slot.url ? new URL(slot.url, ORIGIN).href : undefined,
      };
    })
    .sort((a, b) => a.epoch - b.epoch);
}

async function vacancy(shop, date, partySize, { base = API, dropOnBlock = true } = {}) {
  prepare(shop);
  const svd = date.replaceAll("-", "");
  const body = await withWarmup(
    shop,
    () => getJson(`${base}/find_vacancy?rst_id=${shop.rstId}&svd=${svd}&svps=${partySize}`, shop.url),
    { dropOnBlock },
  );
  return vacancySlots(body, date, partySize, shop.timezone);
}

/**
 * Open slots for one target date, in the same shape the watcher already uses.
 * `disabled` means the date is outside Tabelog's calendar or not bookable
 * online — never "sold out".
 */
export async function availability(shop, target) {
  const { days, jaDays } = await calendar(shop);
  if (!BOOKABLE.has(days.get(target.date))) return { status: "disabled", slots: [] };

  const slots = await vacancy(shop, target.date, shop.partySize);
  if (slots.length || !savedCookies(shop.dir) || !BOOKABLE.has(jaDays?.get(target.date))) {
    return { status: "ok", slots };
  }

  // The English path can list no times for a date the Japanese calendar keeps
  // open. With a session, ask the Japanese path once before calling it empty.
  try {
    const more = await vacancy(shop, target.date, shop.partySize, { base: JA_API, dropOnBlock: false });
    return { status: "ok", slots: more.length ? more : slots };
  } catch {
    return { status: "ok", slots };
  }
}