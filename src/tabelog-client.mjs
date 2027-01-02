// Tabelog calendar client: restaurant URLs, the optional saved session, and the
// paced calendar and vacancy reads. Anonymous and read-only: never signs in,
// never books. Shared by the provider and the catalogue.
import { absorbCookies, cookieHeader, loadSession } from "./auth.mjs";
import { checkStatus, createPacer, memoCycle, readJson, USER_AGENT, XHR_ACCEPT } from "./http.mjs";
import { slotTime } from "./time.mjs";

// Every listed restaurant is in Japan.
export const timezone = "Asia/Tokyo";

export const ORIGIN = "https://tabelog.com";
// The bare Japanese path serves the date list but refuses find_vacancy to
// anonymous clients; the locale-prefixed paths serve both for the same rst_id.
const API = `${ORIGIN}/en/booking/calendar`;
const JA_API = `${ORIGIN}/booking/calendar`;
export const SHOP_PATH = /^\/(?:(?:en|cn|tw|kr|th)\/)?([a-z]+)\/(A\d{4})\/(A\d{6})\/(\d{4,9})\/?$/;
export const HTML_ACCEPT = "text/html, application/xhtml+xml; q=0.9, */*; q=0.5";

// Cloudflare refusals arrive fast and without Retry-After; these hints feed the
// watcher's existing exponential backoff.
const BLOCKED_MS = 900_000;
export const RATE_LIMITED_MS = 600_000;

// Requests are serialized and spaced; a burst from one process is what gets
// refused, not the individual request.
export const pace = createPacer(1500);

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
    rstId: match[4],
  };
}

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Tabelog restaurant URL)");
  const { url, rstId } = parseShopUrl(raw.shop);
  return { shop: rstId, url };
}

export function shopUrl(shop) {
  return shop.url;
}

// A saved session is optional: availability is served anonymously. When one
// exists its cookies ride along, and a 403 drops them for the rest of the run
// rather than letting a stale session hide seats that anonymous access shows.
const savedByDir = new Map();
const rejected = new Set();
// Each config directory's cookies: its saved session plus what Tabelog set.
const jars = new Map();

function savedCookies(dir) {
  if (!dir || rejected.has(dir)) return null;
  if (!savedByDir.has(dir)) {
    const cookies = loadSession(dir, "tabelog")?.cookies;
    savedByDir.set(dir, cookies && typeof cookies === "object" ? cookies : null);
  }
  return savedByDir.get(dir);
}

function resetJar(shop) {
  jars.set(shop.dir, { ...savedCookies(shop.dir) });
}

/** Seed the saved session once per run; warmups keep whatever Cloudflare sets. */
function prepare(shop) {
  if (!shop.dir || jars.has(shop.dir)) return;
  // The jar is stored only once the saved session loaded, so a failed load is retried.
  resetJar(shop);
}

export function requestHeaders(accept, referer) {
  const headers = {
    "User-Agent": USER_AGENT,
    Accept: accept,
    "Accept-Language": "en,ja;q=0.9",
  };
  if (referer) headers.Referer = referer;
  if (accept === XHR_ACCEPT) headers["X-Requested-With"] = "XMLHttpRequest";
  return headers;
}

// A shop without a config directory is an anonymous read: it neither sends
// nor keeps a cookie, so no saved session and nothing the server sets.
async function request(shop, url, { referer, accept }) {
  await pace();
  const headers = requestHeaders(accept, referer);
  const jar = shop.dir && jars.get(shop.dir);
  const cookie = jar && cookieHeader(jar);
  if (cookie) headers.Cookie = cookie;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
  if (jar) absorbCookies(res, jar);
  return res;
}

async function getJson(shop, url, referer) {
  const res = await request(shop, url, { accept: XHR_ACCEPT, referer });
  if (res.status === 403) {
    throw Object.assign(new Error("blocked by Tabelog (403)"), { status: 403, retryAfterMs: BLOCKED_MS, blocked: true });
  }
  return readJson(res, "Tabelog", RATE_LIMITED_MS);
}

/** Load the restaurant page once to pick up the session cookies Cloudflare expects. */
async function warm(shop) {
  resetJar(shop);
  const res = await request(shop, shop.url, { accept: HTML_ACCEPT });
  await res.text();
  checkStatus(res, "Tabelog restaurant page", RATE_LIMITED_MS);
}

async function withWarmup(shop, run, { dropOnBlock = true } = {}) {
  try {
    return await run();
  } catch (err) {
    // An anonymous read has no session to re-warm.
    if (!err.blocked || !shop.dir) throw err;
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

/**
 * The union of two date maps; a date is bookable when either path says so, and
 * unreadable (null) when neither does and one path could not be read.
 */
export function mergeCalendars(primary, secondary) {
  const days = new Map(primary);
  for (const [date, status] of secondary) {
    const current = days.get(date);
    if (current === undefined || (!BOOKABLE.has(current) && (BOOKABLE.has(status) || status === null))) days.set(date, status);
  }
  return days;
}

export function mapCalendar(list) {
  const days = new Map();
  for (const day of list) {
    if (!Number.isInteger(day?.year) || !Number.isInteger(day?.month) || !Number.isInteger(day?.day)) continue;
    const date = `${day.year}-${String(day.month).padStart(2, "0")}-${String(day.day).padStart(2, "0")}`;
    // Unreadable is null, not "not bookable": only a check of that date fails on it.
    days.set(date, Number.isInteger(day.available) ? day.available : null);
  }
  return days;
}

function loadCalendar(_key, shop) {
  return withWarmup(shop, async () => {
    // The English calendar can mark a date unbookable while the Japanese one
    // still lists seats, so read both and take the union. The vacancy call
    // stays on the English path, which serves times anonymously.
    const paths = [API, JA_API].map(async (base) => {
      const body = await getJson(shop, `${base}/initial_vacancy?rst_id=${shop.shop}`, shop.url);
      const list = body?.date_with_status?.dateList ?? body?.list;
      if (!Array.isArray(list)) throw new Error("unexpected calendar payload");
      return mapCalendar(list);
    });
    const [en, ja] = await Promise.allSettled(paths);
    if (en.status === "rejected" && ja.status === "rejected") throw en.reason;
    const enDays = en.value ?? null;
    const jaDays = ja.value ?? null;
    const days = enDays && jaDays ? mergeCalendars(enDays, jaDays) : enDays || jaDays;
    // One side alone still finds seats, but cannot prove the other has none.
    const failed = [en.status === "rejected" && "English", ja.status === "rejected" && "Japanese"].filter(Boolean);
    return { days, jaDays, gap: failed.length ? `${failed[0]} calendar request failed` : null };
  });
}

/** Per-cycle state: one calendar request per shop and session; every target date reads from it, a failed one included. */
export function createContext() {
  return { calendar: memoCycle(loadCalendar) };
}

export function vacancySlots(body, date, partySize, timezone) {
  // The response echoes the request; a mismatch means we cannot trust the slots.
  if (!body || typeof body.selection !== "object" || Array.isArray(body.selection) || body.members !== partySize) {
    throw new Error("unexpected vacancy payload");
  }

  // An entry that cannot be read may be a seat: it fails the poll rather than
  // reading as an empty day.
  const entries = Object.values(body.selection);
  if (entries.some((slot) => typeof slot?.time !== "string" || !/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(slot.time))) {
    throw new Error("unexpected vacancy payload");
  }
  return entries
    .map((slot) => ({
      ...slotTime(date, slot.time.padStart(5, "0"), timezone),
      meal: null,
      url: slot.url ? new URL(slot.url, ORIGIN).href : undefined,
    }))
    .sort((a, b) => a.epoch - b.epoch);
}

async function vacancy(shop, date, partySize, { base = API, dropOnBlock = true } = {}) {
  prepare(shop);
  const svd = date.replaceAll("-", "");
  const body = await withWarmup(
    shop,
    () => getJson(shop, `${base}/find_vacancy?rst_id=${shop.shop}&svd=${svd}&svps=${partySize}`, shop.url),
    { dropOnBlock },
  );
  return vacancySlots(body, date, partySize, shop.timezone);
}

/**
 * Open slots for one target date, in the same shape the watcher already uses.
 * `disabled` means the date is outside Tabelog's calendar; a date it lists as
 * not bookable online answers no slots.
 */
export async function availability(request, target, { context = createContext(), dir } = {}) {
  // `dir` is the config whose saved session the read uses; none is an anonymous read.
  const shop = { ...request, dir };
  prepare(shop);
  // A calendar read with one config's cookies is never another config's answer.
  const { days, jaDays, gap } = await context.calendar(`${shop.shop}\0${dir ?? ""}`, shop);
  // Positives from a partial read still alert; its empty answer is not a proven absence.
  const answer = (slots, missed = gap) =>
    missed ? { status: "ok", slots, coverage: "partial", coverageDetail: missed } : { status: "ok", slots };
  // Beyond the calendar's window nothing is known. A date it lists as not
  // bookable is an empty answer: a seat seen there before has gone.
  if (!days.has(target.date)) return { status: "disabled", slots: [] };
  if (days.get(target.date) === null) throw new Error("unexpected calendar payload");
  if (!BOOKABLE.has(days.get(target.date))) return answer([]);

  const slots = await vacancy(shop, target.date, shop.partySize);
  // An unreadable Japanese status may hide seats, as an open one can.
  const ja = jaDays?.get(target.date);
  if (slots.length || !(BOOKABLE.has(ja) || ja === null)) return answer(slots);
  // An empty English answer for a date the Japanese calendar keeps open can be
  // wrong; without a session the Japanese times cannot be asked.
  if (!savedCookies(shop.dir)) {
    return answer(slots, [gap, "the Japanese calendar may list this date but no session can read its times"].filter(Boolean).join("; "));
  }

  // The English path can list no times for a date the Japanese calendar keeps
  // open. With a session, ask the Japanese path once before calling it empty;
  // a refusal there leaves the English answer standing, but incomplete.
  try {
    const more = await vacancy(shop, target.date, shop.partySize, { base: JA_API, dropOnBlock: false });
    return answer(more.length ? more : slots);
  } catch (err) {
    if (err.status === undefined) throw err;
    return answer(slots, [gap, `Japanese vacancy fallback failed: ${err.message}`].filter(Boolean).join("; "));
  }
}
