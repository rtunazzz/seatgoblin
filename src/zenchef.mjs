// Zenchef (formerly Formitable, Resengo, and Zenchef) availability, anonymous and
// read-only. The public booking page is server-rendered, so one GET for a date
// carries that date's whole slot grid in its Next.js state. A slot names the party
// sizes it can seat, which is what a target date and party size are matched
// against. No account, no booking: the alert links to the booking page itself.
import { httpError, memoAsync, memoCycle, rateLimitError, USER_AGENT } from "./http.mjs";
import { slotTime } from "./time.mjs";

export const label = "Zenchef";
export const hosts = /(^|\.)zenchef\.com$/i;
// The shift name is the venue's own service label, so a meal filter can read it.
export const features = { meal: true, link: true };
// Zenchef's market is France and the Benelux; a venue elsewhere sets its own timezone.
export const timezone = "Europe/Amsterdam";

const SITE = "https://bookings.zenchef.com";
const ID = /^\d+$/;
const SLOT_TIME = /^(\d{2}):(\d{2})$/;
const NEXT_DATA = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i;

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the numeric Zenchef venue id or its booking-page URL)");
  const value = String(raw.shop).trim();
  if (ID.test(value)) return { shop: value };
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`shop "${raw.shop}" is not a numeric Zenchef venue id or a bookings.zenchef.com/results URL`);
  }
  if (!hosts.test(url.hostname)) throw new Error(`shop "${raw.shop}" is not a Zenchef booking URL`);
  const rid = url.searchParams.get("rid");
  if (!rid || !ID.test(rid)) throw new Error(`shop "${raw.shop}" carries no rid`);
  return { shop: rid };
}

export function shopUrl(shop) {
  return `${SITE}/results?rid=${shop.shop}`;
}

/** The booking page for one date and party: it preselects both. */
export function slotUrl(shop, date) {
  return `${SITE}/results?${new URLSearchParams({ rid: shop.shop, day: date, pax: String(shop.partySize) })}`;
}

/**
 * The venue's own state from a booking page. A venue Zenchef does not serve, and a
 * date outside the venue's calendar, both render the `/unavailable` page with an
 * empty grid, so the page name is what tells them apart — never the empty grid.
 */
async function page(rid, date) {
  const params = new URLSearchParams({ rid });
  if (date) params.set("day", date);
  const res = await fetch(`${SITE}/results?${params}`, {
    headers: { accept: "text/html", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(20000),
  });
  // A 429 keeps its Retry-After, so the watcher defers this provider alone.
  if (res.status === 429) throw rateLimitError("Zenchef", res);
  if (!res.ok) throw httpError("Zenchef", res);
  const html = await res.text();
  const data = NEXT_DATA.exec(html)?.[1];
  if (!data) throw new Error("unexpected Zenchef response");
  let body;
  try {
    body = JSON.parse(data);
  } catch {
    throw new Error("unexpected Zenchef response");
  }
  const state = body?.props?.initialState?.appStoreState;
  if (!state || typeof state !== "object") throw new Error("unexpected Zenchef response");
  return { page: body.page, state };
}

// One extra request per shop per process proves the venue exists, so a wrong rid
// fails loudly instead of reading as a venue with no availability ever.
const venue = memoAsync(async (rid) => {
  const { page: route, state } = await page(rid, null);
  if (route !== "/results" || typeof state.name !== "string" || !state.name) {
    throw new Error(`Zenchef venue ${rid} does not exist`);
  }
  return { name: state.name };
});

/**
 * Tables for one date at one party size. A slot is a table when its shift and the
 * slot itself are open and its `possible_guests` names the party size; a seat only
 * `waitlist_possible_guests` names is a waitlist seat. `marked_as_full` is not
 * consulted: every observed full shift also listed no possible guests, so it never
 * adds a table and consulting it could only hide one.
 */
export function availabilitySlots(state, { date, partySize, timezone: zone, url }) {
  const shifts = state.dailyAvailabilities?.[date]?.shifts;
  if (!Array.isArray(shifts)) throw new Error("unexpected Zenchef availability payload");
  const slots = [];
  for (const shift of shifts) {
    if (!Array.isArray(shift?.shift_slots)) throw new Error("unexpected Zenchef availability payload");
    if (shift.closed === true) continue;
    for (const slot of shift.shift_slots) {
      const clock = SLOT_TIME.exec(slot?.slot_name);
      if (!clock || !Number.isInteger(slot.interval_in_minutes)) throw new Error("unexpected Zenchef slot time");
      if (!Array.isArray(slot.possible_guests) || !Array.isArray(slot.waitlist_possible_guests)) {
        throw new Error("unexpected Zenchef availability payload");
      }
      // A late slot past midnight is the next calendar date's; this target cannot claim it.
      if (slot.closed === true || slot.interval_in_minutes >= 1440) continue;
      const mode = slot.possible_guests.includes(partySize)
        ? "instant"
        : slot.waitlist_possible_guests.includes(partySize)
          ? "waitlist"
          : null;
      if (!mode) continue;
      slots.push({
        ...slotTime(date, `${clock[1]}:${clock[2]}`, zone),
        meal: typeof shift.name === "string" ? shift.name : null,
        mode,
        note: null,
        url,
      });
    }
  }
  return slots.sort((a, b) => a.epoch - b.epoch);
}

/** Per-cycle state: one page per venue and date, shared by every party size, since `pax` filters nothing. */
export function createContext() {
  return memoCycle((key, rid, date) => page(rid, date));
}

/**
 * Tables for one target date. The `/unavailable` page is a date outside the
 * venue's calendar, or a venue that stopped taking bookings since the probe; neither
 * can say a seen table is gone, so it is `disabled`. At startup the probe fails both
 * a wrong rid and a venue that no longer takes bookings.
 */
export async function availability(shop, target, { context = createContext() } = {}) {
  await venue(shop.shop);
  const { page: route, state } = await context(`${shop.shop}|${target.date}`, shop.shop, target.date);
  if (route === "/unavailable") return { status: "disabled", slots: [] };
  // The page echoes the date it answered for; a different one would misdate every slot.
  if (!state.dailyAvailabilities?.[target.date]) throw new Error("unexpected Zenchef response (wrong date)");
  return {
    status: "ok",
    slots: availabilitySlots(state, {
      date: target.date,
      partySize: shop.partySize,
      timezone: shop.timezone,
      url: slotUrl(shop, target.date),
    }),
  };
}
