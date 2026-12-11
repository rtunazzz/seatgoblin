// Nesnězeno/Munch discounted food offers. Anonymous, read-only inventory; pickup
// intervals are continuous windows, never restaurant-table availability.
import { epochAt, parseClock } from "./time.mjs";

const API = "https://api.service.munch.eco/v1";
const SITE = "https://shop.nesnezeno.eco";
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const WINDOW = /^(\d{2}:\d{2}) - (\d{2}:\d{2})$/;

export const kind = "offer";
export const dateless = true;
export const timezone = "Europe/Prague";

export function statePrefix(shop) {
  return `nesnezeno:${shop.shop}`;
}

export function parseShop(raw) {
  const value = String(raw.shop || "").trim();
  let latitude;
  let longitude;
  const coordinates = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(value);
  if (coordinates) {
    latitude = Number(coordinates[1]);
    longitude = Number(coordinates[2]);
  } else {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new Error("shop is required (Nesnězeno coordinates as latitude,longitude or a shop.nesnezeno.eco URL)");
    }
    if (url.hostname !== "shop.nesnezeno.eco") throw new Error("Nesnězeno shop must be a shop.nesnezeno.eco URL");
    const lat = raw.latitude ?? url.searchParams.get("latitude");
    const lon = raw.longitude ?? url.searchParams.get("longitude");
    latitude = lat === null || lat === "" ? NaN : Number(lat);
    longitude = lon === null || lon === "" ? NaN : Number(lon);
  }
  const radius = Number(raw.radius ?? 10);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("Nesnězeno requires finite latitude and longitude coordinates");
  }
  if (!Number.isFinite(radius) || radius <= 0 || radius > 300) throw new Error("Nesnězeno radius must be greater than 0 and at most 300 km");
  return { shop: `${latitude},${longitude}`, latitude, longitude, radius, url: SITE };
}

export function shopUrl() {
  return SITE;
}

export function offerUrl(slug) {
  return `${SITE}/product/${encodeURIComponent(slug)}`;
}

function validDate(date) {
  if (!DATE.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

/** Null is an inactive/malformed row; malformed fields on a live row are errors. */
export function offerFromRow(row, { now = Date.now(), timezone: zone = timezone, prefix = "nesnezeno" } = {}) {
  if (row?.__typename && row.__typename !== "Product") return null;
  if (row?.currency !== "CZK") return null;
  const match = WINDOW.exec(row.pickup_intervals || "");
  if (!validDate(row.pickup_date || "") || !match) return null;
  if (parseClock(match[1]) >= 86_400 || parseClock(match[2]) >= 86_400 || match[1] >= match[2]) return null;
  if (epochAt(row.pickup_date, match[2], zone) <= now) return null;

  if (typeof row.id !== "string" || !row.id || typeof row.slug !== "string" || !row.slug || typeof row.name !== "string" || !row.name) {
    throw new Error("unexpected Nesnězeno product identity");
  }
  if (!Number.isSafeInteger(row.stock_quantity) || row.stock_quantity < 0) throw new Error("unexpected Nesnězeno stock quantity");
  const price = Number(row.price_formatted) / 100;
  const originalPrice = Number(row.regular_price_formatted) / 100;
  if (!Number.isFinite(price) || price < 0 || !Number.isFinite(originalPrice) || originalPrice < 0) {
    throw new Error("unexpected Nesnězeno price");
  }
  const vendor = typeof row.vendor?.name === "string" ? row.vendor.name.trim() : "";
  if (!vendor) throw new Error("unexpected Nesnězeno vendor");

  return {
    kind,
    id: row.id,
    name: row.name,
    vendor,
    stock: row.stock_quantity,
    price,
    originalPrice,
    currency: "CZK",
    pickupDate: row.pickup_date,
    pickupWindow: row.pickup_intervals,
    url: offerUrl(row.slug),
    image: typeof row.thumbnail === "string" ? row.thumbnail : null,
    stateKey: `${prefix}|${row.pickup_date}|${row.id}|${row.pickup_intervals}`,
  };
}

function retryAfterMs(res, now) {
  const value = res.headers.get("retry-after");
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  return Math.max(0, Date.parse(value) - now);
}

async function fetchPages(path, params, { fetchImpl, now }) {
  const rows = [];
  let page = 1;
  let total = null;
  do {
    const query = new URLSearchParams({ ...params, page: String(page), per_page: "1000" });
    const res = await fetchImpl(`${API}/${path}?${query}`, {
      headers: { accept: "application/json", "accept-encoding": "br", "language-code": "cs" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const err = new Error(`Nesnězeno HTTP ${res.status}`);
      if (res.status === 429 || res.status === 503) err.retryAfterMs = retryAfterMs(res, now);
      throw err;
    }
    const body = await res.json().catch(() => null);
    if (!Array.isArray(body?.data) || !Number.isInteger(body.meta?.total_found) || body.meta.total_found < 0) {
      throw new Error("unexpected Nesnězeno product response");
    }
    rows.push(...body.data);
    total = body.meta.total_found;
    if (!body.data.length && rows.length < total) throw new Error("incomplete Nesnězeno product pagination");
    page++;
  } while (rows.length < total);
  return rows;
}

/** A channel id the state file can hold and load back: a non-blank string or a safe integer. */
function channelId(id) {
  if (typeof id === "number") return Number.isSafeInteger(id) ? String(id) : null;
  return typeof id === "string" && id.trim() ? id : null;
}

export async function availability(shop, _target, { state, now = Date.now(), fetchImpl = fetch } = {}) {
  const prefix = statePrefix(shop);
  const geo = {
    latitude: String(shop.latitude),
    longitude: String(shop.longitude),
    radius: String(shop.radius),
    orderby: "distance",
    order: "asc",
  };
  // Deliberately unfiltered: a valid zero-stock row resets the restock baseline.
  const discovered = await fetchPages("products/discover", geo, { fetchImpl, now });
  const channels = new Set(state?.getValue(`${prefix}|channels`) || []);
  // Channels are only ever added, never dropped: an unknown channel id answers
  // 200 with an empty list, the same as an active channel that sold out, so its
  // absence from discovery proves nothing. Forgetting one loses its restocks.
  for (const row of discovered) {
    if (row?.__typename !== "Channel") continue;
    const id = channelId(row.id);
    if (id !== null) channels.add(id);
  }

  const rows = [...discovered];
  for (const channelId of [...channels].sort()) {
    rows.push(...await fetchPages("products", { channelId }, { fetchImpl, now }));
  }

  const offers = new Map();
  for (const row of rows) {
    const offer = offerFromRow(row, { now, timezone: shop.timezone, prefix });
    if (offer) offers.set(offer.stateKey, offer);
  }
  const items = [...offers.values()].sort((a, b) => a.pickupDate.localeCompare(b.pickupDate) || a.pickupWindow.localeCompare(b.pickupWindow) || a.id.localeCompare(b.id));
  const values = { [`${prefix}|channels`]: [...channels].sort() };
  for (const offer of items) values[offer.stateKey] = offer.stock;
  return { status: "ok", kind, prefix, baselineKey: `${prefix}|baseline`, items, values };
}
