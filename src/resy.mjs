// Resy client. Availability and booking are plain HTTP: /4/find, /3/details,
// /3/book. The public client key is only an app identifier, so it can be
// overridden when Resy rotates it.
import { clearSession, loadSession as readSession, saveSession } from "./auth.mjs";
import { epochAt, parseClock } from "./time.mjs";

const API = "https://api.resy.com";
const PUBLIC_KEY = "VbWk7s3L4KiK5fzlO7JD3Q5EYolJI7n5";
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const NAME = "resy";
const URL_SHOP = /^https:\/\/resy\.com\/(?:cities\/([^/]+)\/)?venues\/([^/?#]+)/;

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Resy venue id or URL)");
  const value = String(raw.shop).trim();
  if (/^\d+$/.test(value)) return { shop: value };
  const match = URL_SHOP.exec(value);
  if (!match) throw new Error(`shop "${raw.shop}" is not a Resy venue id or URL`);
  const id = /[?&]venue_id=(\d+)/.exec(value)?.[1];
  return { shop: id || match[2], ...(id ? {} : { slug: match[2] }), ...(match[1] ? { city: match[1] } : {}) };
}

export function shopUrl(shop) {
  if (shop.city && shop.slug) return `https://resy.com/cities/${shop.city}/venues/${shop.slug}`;
  if (shop.slug) return `https://resy.com/venues/${shop.slug}`;
  return `https://resy.com/venues/${shop.shop}`;
}

function apiKey() {
  return process.env.RESY_API_KEY || PUBLIC_KEY;
}

function headers(session) {
  return {
    authorization: `ResyAPI api_key="${apiKey()}"`,
    accept: "application/json, text/plain, */*",
    "accept-language": "en-US,en;q=0.9",
    "user-agent": USER_AGENT,
    origin: "https://resy.com",
    referer: "https://resy.com/",
    ...(session?.token ? { "x-resy-auth-token": session.token, "x-resy-universal-auth": session.token } : {}),
  };
}

async function call(path, { method = "GET", query, form, json, session } = {}) {
  const url = new URL(path, API);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  const res = await fetch(url, {
    method,
    headers: {
      ...headers(session),
      ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      ...(json ? { "content-type": "application/json" } : {}),
    },
    body: form ? new URLSearchParams(form) : json ? JSON.stringify(json) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  if (res.status === 401 || res.status === 419 || res.status === 403) {
    const err = new Error(`Resy rejected the session (HTTP ${res.status})`);
    err.auth = true;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error("rate limited by Resy (429)");
    err.retryAfterMs = 300_000;
    throw err;
  }
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Resy HTTP ${res.status}${body?.message ? `: ${body.message}` : ""}`);
  return body;
}

const slugCache = new Map();

async function venueId(shop) {
  if (/^\d+$/.test(shop.shop)) return shop.shop;
  if (slugCache.has(shop.shop)) return slugCache.get(shop.shop);
  const body = await call("/3/venuesearch/search", {
    method: "POST",
    json: { query: shop.slug || shop.shop, per_page: 20 },
  });
  const hit = (body?.search?.hits || []).find((item) => item.url_slug === (shop.slug || shop.shop));
  if (!hit?.id?.resy) throw new Error(`could not resolve Resy venue "${shop.slug || shop.shop}"`);
  slugCache.set(shop.shop, String(hit.id.resy));
  return String(hit.id.resy);
}

export function availabilitySlots(venues, { partySize, timezone, url }) {
  const slots = [];
  for (const entry of venues || []) {
    const venue = entry.venue || {};
    const zone = venue.location?.time_zone || timezone;
    for (const slot of entry.slots || []) {
      const start = slot?.date?.start;
      if (typeof start !== "string") continue;
      const [date, clock] = start.split(" ");
      if (!date || !clock) throw new Error("unexpected Resy slot time");
      const hhmm = clock.slice(0, 5);
      const min = slot?.size?.min;
      const max = slot?.size?.max;
      if (Number.isInteger(min) && partySize < min) continue;
      if (Number.isInteger(max) && partySize > max) continue;
      const payment = slot.payment || {};
      const fee = payment.cancellation_fee ?? payment.deposit_fee;
      slots.push({
        epoch: Math.floor(epochAt(date, hhmm, zone) / 1000),
        seconds: parseClock(hhmm),
        meal: null,
        mode: "instant",
        note: [slot.config?.type, fee ? `fee ${fee}` : null].filter(Boolean).join(" · ") || null,
        url: shopUrl({ ...url, slug: venue.url_slug, city: venue.location?.url_slug }),
        configToken: slot.config?.token || null,
        configId: slot.config?.id || null,
      });
    }
  }
  return slots.sort((a, b) => a.epoch - b.epoch);
}

export async function availability(shop, target) {
  const id = await venueId(shop);
  const body = await call("/4/find", {
    query: { lat: 0, long: 0, day: target.date, party_size: shop.partySize, venue_id: id },
  });
  return {
    status: "ok",
    slots: availabilitySlots(body?.results?.venues || [], {
      partySize: shop.partySize,
      timezone: shop.timezone,
      url: shop,
    }),
  };
}

export function loadSession(dir) {
  const session = readSession(dir, NAME);
  return session?.token ? session : null;
}

export async function login({ email, password }) {
  if (!email || !password) throw new Error("Resy login needs an email and password");
  const body = await call("/4/auth/password", {
    method: "POST",
    form: { email, password },
  });
  if (!body?.token) throw new Error("Resy login did not return a token");
  return { token: body.token, user: body };
}

export function saveLogin(dir, session) {
  return saveSession(dir, NAME, session);
}

export function forget(dir) {
  clearSession(dir, NAME);
}

export async function prepare(shop, slot, { session }) {
  if (!session?.token) throw Object.assign(new Error("Resy session is missing"), { auth: true });

  let configToken = slot.configToken;
  if (!configToken) {
    const id = await venueId(shop);
    const body = await call("/4/find", {
      query: { lat: 0, long: 0, day: slot.date, party_size: shop.partySize, venue_id: id },
    });
    const match = availabilitySlots(body?.results?.venues || [], {
      partySize: shop.partySize,
      timezone: shop.timezone,
      url: shop,
    }).find((item) => item.epoch === slot.epoch);
    if (!match) throw new Error("that Resy slot is gone");
    configToken = match.configToken;
  }

  const details = await call("/3/details", {
    query: { config_id: configToken, day: slot.date, party_size: shop.partySize },
    session,
  });
  return {
    summary: {
      date: slot.date,
      time: slot.time,
      party: shop.partySize,
      course: details?.config?.type || null,
      price: details?.payment?.amounts?.total ?? null,
      card: details?.payment?.config?.type === "free" ? "not required" : "required",
      cancelPolicy: details?.cancellation?.display?.policy?.join(" ") || null,
    },
    bookToken: details?.book_token?.value,
    payment: details?.payment || null,
  };
}

export async function confirm(shop, prepared, { session }) {
  if (!prepared.bookToken) throw new Error("Resy details did not return a book token");
  const payment = prepared.payment;
  const form = { book_token: prepared.bookToken, source_id: "resy.com-venue-details" };
  if (payment?.config?.type !== "free" && payment?.config?.type !== undefined) {
    const id = process.env.RESY_PAYMENT_METHOD_ID;
    if (!id) throw new Error("Resy wants a payment method; set RESY_PAYMENT_METHOD_ID to your saved card id");
    form.struct_payment_method = JSON.stringify({ id: Number(id) });
  }
  const body = await call("/3/book", { method: "POST", form, session });
  return { status: "booked", url: shopUrl(shop), reservation: body?.reservation || body };
}

export function release() {
  // Resy book tokens expire on their own; there is no hold to cancel.
}

export const booking = { prepare, confirm, release, loadSession, login, saveLogin, forget, needsSession: true };