// Guestplan availability, anonymous and read-only. The booking widget a venue
// embeds carries its account's access key, and the public API behind that widget
// answers a plain fetch. One request reads one date for one party size. No
// account, no booking: the alert links to the account's booking widget.
import { createPacer, readJson } from "./http.mjs";
import { slotTime } from "./time.mjs";

export const label = "Guestplan";
export const hosts = /(^|\.)guestplan\.com$/i;
// Its widget URL does not name the venue, so setup takes `--venue-id`.
export const features = { venueId: true };
// Guestplan is Dutch and Belgian first; a venue elsewhere needs its own timezone.
export const timezone = "Europe/Amsterdam";

const API = "https://etender-connect.com/v1";
const ID = /^\d+$/;
const KEY = /^[0-9a-zA-Z]+$/;
const SLOT_TIME = /^(\d{2}):(\d{2})$/;

// The key is the widget's public identifier, not a login: it is in the page
// source of every venue using Guestplan.
export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the numeric Guestplan venue id)");
  const value = String(raw.shop).trim();
  const key = String(raw.accessKey ?? "").trim();
  if (!key) {
    throw new Error(
      "accessKey is required (the access key in the venue's own widget script: _gstpln.accessKey)",
    );
  }
  if (!KEY.test(key)) throw new Error("accessKey must be the alphanumeric key from the venue's widget script");
  if (!ID.test(value)) {
    throw new Error(
      `shop "${raw.shop}" is not a numeric Guestplan venue id (a shared key lists them: ` +
        `curl -H "Authorization: AccessKey <key>" ${API}/restaurants)`,
    );
  }
  return { shop: value, accessKey: key };
}

/** The account's booking widget; no verified link takes a venue, date, or time. */
export function shopUrl(shop) {
  return `https://widget.guestplan.com/?ak=${encodeURIComponent(shop.accessKey)}`;
}

// A burst of back-to-back reads is what this host refuses, not the rate itself.
const pace = createPacer(250);

async function read(shop, date, partySize) {
  const [year, month, day] = date.split("-");
  const params = new URLSearchParams({ partysize: String(partySize) });
  await pace();
  const res = await fetch(`${API}/restaurants/${shop.shop}/availability/${year}/${month}/${day}?${params}`, {
    headers: { authorization: `AccessKey ${shop.accessKey}`, accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  const body = await readJson(res, "Guestplan");
  // The API always answers the full day grid, so an empty one is a changed API, not a closed day.
  if (!Array.isArray(body) || !body.length) throw new Error("unexpected Guestplan response");
  return body;
}

/**
 * Open slots for one date at one party size. A closed slot carries no inventory,
 * and a slot open only for the waitlist is a waitlist seat, never a table.
 */
export function availabilitySlots(rows, { date, timezone: zone, url }) {
  const slots = [];
  for (const row of rows) {
    const clock = SLOT_TIME.exec(row?.localTime);
    if (!clock) throw new Error("unexpected Guestplan slot time");
    if (![row.isOpen, row.isAvailable, row.isAvailableWithWaitlist].every((flag) => typeof flag === "boolean")) {
      throw new Error("unexpected Guestplan slot flags");
    }
    if (row.isOpen !== true) continue;
    const mode = row.isAvailable === true ? "instant" : row.isAvailableWithWaitlist === true ? "waitlist" : null;
    if (!mode) continue;
    slots.push({
      ...slotTime(date, `${clock[1]}:${clock[2]}`, zone),
      meal: null,
      mode,
      note: null,
      url,
    });
  }
  return slots.sort((a, b) => a.epoch - b.epoch);
}

/**
 * Open slots for one target date. A day the venue's calendar does not hold reads
 * as closed: this API answers a full 15-minute grid either way, so a date beyond
 * the horizon cannot be told apart from a day the venue does not trade.
 */
export async function availability(shop, target) {
  const rows = await read(shop, target.date, shop.partySize);
  return {
    status: "ok",
    slots: availabilitySlots(rows, { date: target.date, timezone: shop.timezone, url: shopUrl(shop) }),
  };
}
