// Dish Cult (ResDiary) availability, anonymous and read-only. ResDiary's widget API
// answers a plain fetch, while the Dish Cult frontend's own API sits behind a
// Cloudflare challenge Node cannot pass. Setup is read once per shop per process unless it came back empty;
// each date then costs one AvailabilitySearch for the whole service day. No
// account, no booking: the alert links to Dish Cult for that time and party.
import { memoAsync, readJson } from "./http.mjs";
import { slotTime } from "./time.mjs";

export const label = "Dish Cult";
export const hosts = /(^|\.)dishcult\.com$/i;
export const features = { link: true };
// Every venue is in Prague; a shop that names no timezone takes it.
export const timezone = "Europe/Prague";

const API = "https://booking.resdiary.com/api/Restaurant";
const SLUG = /^[a-zA-Z0-9_-]+$/;
const PATH = /^\/restaurant\/([a-zA-Z0-9_-]+)\/?$/;
// Restaurant-local wall time with no offset.
const SLOT_TIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2})?$/;

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Dish Cult microsite name or restaurant URL)");
  const value = String(raw.shop).trim();
  let slug = null;
  if (SLUG.test(value)) slug = value;
  else if (/^https?:\/\//i.test(value)) slug = PATH.exec(new URL(value).pathname)?.[1];
  if (!slug) throw new Error(`shop "${raw.shop}" is not a Dish Cult microsite name or dishcult.com/restaurant URL`);
  // Dish Cult redirects mixed case to the lowercase page; the API takes either.
  return { shop: slug.toLowerCase() };
}

export function shopUrl(shop) {
  return `https://dishcult.com/restaurant/${shop.shop}`;
}

/** The frontend's own booking link for one date, time, and party. */
export function slotUrl(shop, date, hhmm, promotionId) {
  const params = { covers: String(shop.partySize), bookingDate: date, bookingTime: hhmm };
  if (promotionId) params.promotionId = String(promotionId);
  return `${shopUrl(shop)}?${new URLSearchParams(params)}`;
}

async function get(slug, path, params) {
  const res = await fetch(`${API}/${slug}/${path}?${new URLSearchParams(params)}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  const body = await readJson(res, "Dish Cult");
  if (!body || typeof body !== "object") throw new Error("unexpected Dish Cult response");
  return body;
}

// An empty answer is asked again: it must not pin the venue as `disabled`.
const setup = memoAsync(
  async (slug, date) => {
    const body = await get(slug, "Setup", { date, channelCode: "ONLINE" });
    if (!Array.isArray(body.Services)) throw new Error("unexpected Dish Cult setup payload");
    return body;
  },
  { keep: (body) => body.Services.length > 0 },
);

const money = (amount, currency) => (currency ? `${Number(amount)} ${currency}` : String(Number(amount)));

/** The one service window that contains a slot's time, when there is exactly one. */
function serviceName(services, time) {
  const matches = services.filter((service) => service.TimeFrom <= time && time <= service.LastBookingTime);
  return matches.length === 1 ? matches[0].Name : null;
}

/**
 * Open slots for one date. A time with standard seats is one slot; a time that
 * is promotion-only links its first promotion and says what it costs. Fee and
 * card facts are repeated from the venue's own fields, never inferred.
 */
export function availabilitySlots(body, { date, timezone, currency, services, url }) {
  const slots = [];
  for (const entry of body.TimeSlots) {
    const match = SLOT_TIME.exec(entry?.TimeSlot);
    if (!match) throw new Error("unexpected Dish Cult slot time");
    // A slot after midnight is the next calendar date's; this target cannot claim it.
    if (match[1] !== date) continue;
    const hhmm = match[2];
    // A flag that cannot be read may hide a seat; it must not read as "no seat".
    if (typeof entry.HasStandardAvailability !== "boolean" ||
        (!entry.HasStandardAvailability && !Array.isArray(entry.AvailablePromotions))) {
      throw new Error("unexpected Dish Cult slot availability");
    }

    let promotionId = null;
    const note = [];
    if (entry.HasStandardAvailability === true) {
      if (entry.StandardAvailabilityFeeAmount > 0) note.push(`fee ${money(entry.StandardAvailabilityFeeAmount, currency)}`);
      if (body.StandardAvailabilityMayRequireCreditCard === true) note.push("card may be required");
    } else {
      const offer = entry.AvailablePromotions[0];
      if (!offer) continue;
      const details = body.Promotions?.find((item) => item.Id === offer.Id) ?? {};
      promotionId = offer.Id;
      note.push(details.Name || "promotion");
      if (offer.BasePrice > 0) note.push(`base price ${money(offer.BasePrice, currency)}`);
      if (offer.FeeAmount > 0) note.push(`fee ${money(offer.FeeAmount, currency)}`);
      if (details.MayRequireCreditCard === true) note.push("card may be required");
    }
    if (entry.IsLeaveTimeRequired === true) note.push(`leave by ${String(entry.LeaveTime).slice(0, 5)}`);

    slots.push({
      ...slotTime(date, hhmm, timezone),
      meal: serviceName(services, `${hhmm}:00`),
      mode: "instant",
      offerKey: promotionId ? `promotion:${promotionId}` : "standard",
      note: note.join(" · ") || null,
      url: url(date, hhmm, promotionId),
    });
  }
  return slots.sort((a, b) => a.epoch - b.epoch);
}

/**
 * Open slots for one target date. A venue with no online service configured is
 * `disabled`: its empty answers cannot be told apart from a full restaurant.
 */
export async function availability(shop, target) {
  const rules = await setup(shop.shop, target.date);
  if (!rules.Services.length) return { status: "disabled", slots: [] };

  const body = await get(shop.shop, "AvailabilitySearch", {
    date: target.date,
    covers: String(shop.partySize),
    channelCode: "ONLINE",
    areaId: "0",
    availabilityType: "Reservation",
  });
  if (!Array.isArray(body.TimeSlots)) throw new Error("unexpected Dish Cult availability payload");

  return {
    status: "ok",
    slots: availabilitySlots(body, {
      date: target.date,
      timezone: shop.timezone,
      currency: typeof rules.CurrencyCode === "string" ? rules.CurrencyCode : "",
      services: rules.Services,
      url: (date, hhmm, promotionId) => slotUrl(shop, date, hhmm, promotionId),
    }),
  };
}
