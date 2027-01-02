// Nesnězeno/Munch discounted food offers. Anonymous, read-only inventory; pickup
// intervals are continuous windows, never restaurant-table availability.
import { checkStatus, httpError, memoCycle, retryAfterMs } from "./http.mjs";
import { epochAt, isCalendarDate, parseClock } from "./time.mjs";

const API = "https://api.service.munch.eco/v1";
const SITE = "https://shop.nesnezeno.eco";
const WINDOW = /^(\d{2}:\d{2}) - (\d{2}:\d{2})$/;

export const label = "Nesnězeno";
export const hosts = /(^|\.)nesnezeno\.eco$/i;
export const features = { price: true, minPollSeconds: 60 };
export const currency = "CZK";
export const kind = "offer";
export const dateless = true;
export const timezone = "Europe/Prague";

// The distance is part of an area's identity: offers already on sale in an
// area that changed size are its new silent baseline, and the channels it
// remembered from its old size are not its own.
export function statePrefix(shop) {
  return `nesnezeno:${shop.shop}/${shop.radius}km`;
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
    latitude = lat == null || lat === "" ? NaN : Number(lat);
    longitude = lon == null || lon === "" ? NaN : Number(lon);
  }
  const radius = Number(raw.radius ?? 10);
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw new Error("Nesnězeno requires finite latitude and longitude coordinates");
  }
  if (!Number.isFinite(radius) || radius <= 0 || radius > 300)
    throw new Error("Nesnězeno radius must be greater than 0 and at most 300 km");
  return { shop: `${latitude},${longitude}`, latitude, longitude, radius, url: SITE };
}

export function shopUrl() {
  return SITE;
}

export function offerUrl(slug) {
  return `${SITE}/product/${encodeURIComponent(slug)}`;
}

/** Null is an inactive/malformed row; malformed fields on a live row are errors. */
export function offerFromRow(row, { now = Date.now(), timezone: zone = timezone, prefix = "nesnezeno" } = {}) {
  if (row?.__typename && row.__typename !== "Product") return null;
  if (row?.currency !== "CZK") return null;
  const match = WINDOW.exec(row.pickup_intervals || "");
  if (!isCalendarDate(row.pickup_date) || !match) return null;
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
    // The vendor's own id, which a hosted friend hides a shop by; its name can change.
    vendorId: typeof row.vendor?.id === "string" || Number.isSafeInteger(row.vendor?.id) ? String(row.vendor.id) : null,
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

/**
 * Every page of a listing, and whether it is `complete`: a listing whose total
 * changed between pages may have shifted a row past the page boundary.
 */
async function fetchPages(path, params, { context, fetchImpl, now }) {
  const rows = [];
  let page = 1;
  let total = null;
  let complete = true;
  do {
    const query = new URLSearchParams({ ...params, page: String(page), per_page: "1000" });
    if (context) context.fetches++;
    const res = await fetchImpl(`${API}/${path}?${query}`, {
      headers: { accept: "application/json", "accept-encoding": "br", "language-code": "cs" },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 503) throw Object.assign(httpError("Nesnězeno", res), { retryAfterMs: retryAfterMs(res, 0, now) });
    checkStatus(res, "Nesnězeno", 0, now);
    const body = await res.json().catch(() => null);
    if (!Array.isArray(body?.data) || !Number.isInteger(body.meta?.total_found) || body.meta.total_found < 0) {
      throw new Error("unexpected Nesnězeno product response");
    }
    rows.push(...body.data);
    if (total !== null && body.meta.total_found !== total) complete = false;
    total = body.meta.total_found;
    if (!body.data.length && rows.length < total) throw new Error("incomplete Nesnězeno product pagination");
    page++;
  } while (rows.length < total);
  return { rows, complete };
}

/** A channel id the state file can hold and load back: a non-blank string or a safe integer. */
function channelId(id) {
  if (typeof id === "number") return Number.isSafeInteger(id) ? String(id) : null;
  return typeof id === "string" && id.trim() ? id : null;
}

const EARTH_KM = 6371;
// A shared read reaches this far past its members, so a row the API places
// just inside one of them (its distances agree with ours to 0.00001 km) is in it.
const SHARED_MARGIN_KM = 0.01;
const MAX_RADIUS_KM = 300;

/** Great-circle km between two points: the API's own `distance` to 0.00001 km. */
export function distanceKm(a, b) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.latitude - a.latitude) * rad) / 2) ** 2 +
    Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(((b.longitude - a.longitude) * rad) / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.sqrt(Math.min(1, h)));
}

/** A row's point, or null when its coordinates cannot be read. */
function rowPoint(row) {
  const read = (v) => (typeof v === "number" || (typeof v === "string" && v.trim()) ? Number(v) : NaN);
  const point = { latitude: read(row?.latitude), longitude: read(row?.longitude) };
  return Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180 ? point : null;
}

const circleKey = (circle, radius) => `${circle.latitude},${circle.longitude},${radius}`;

/**
 * `group` grown to take in `area`: the smallest circle around both, measured
 * exactly around its rounded centre. Null when that covers more ground than
 * its distinct circles do apart: with offers spread evenly, its read would
 * then hold more rows, so maybe more pages, than their own reads did.
 */
function grown(group, area) {
  const members = [...group.members, area];
  const d = distanceKm(group, area);
  const t = d + area.radius <= group.radius ? 0 : (d + area.radius - group.radius) / 2 / d;
  const round = (v) => Math.round(v * 1e5) / 1e5;
  const centre = t
    ? {
        latitude: round(group.latitude + (area.latitude - group.latitude) * t),
        longitude: round(group.longitude + (area.longitude - group.longitude) * t),
      }
    : group;
  const radius = Math.max(...members.map((m) => distanceKm(centre, m) + m.radius));
  const circles = new Map(members.map((m) => [circleKey(m, m.radius), m.radius]));
  if (radius + SHARED_MARGIN_KM > MAX_RADIUS_KM || radius ** 2 > [...circles.values()].reduce((sum, r) => sum + r ** 2, 0)) return null;
  return { latitude: centre.latitude, longitude: centre.longitude, radius, members };
}

/** The cycle's areas in groups that one discovery read answers: largest first, each joins the first group it fits. */
function groupAreas(areas) {
  const groups = [];
  for (const area of [...areas].sort((a, b) => b.radius - a.radius)) {
    const i = groups.findIndex((group) => grown(group, area));
    if (i < 0) groups.push({ latitude: area.latitude, longitude: area.longitude, radius: area.radius, members: [area] });
    else groups[i] = grown(groups[i], area);
  }
  return groups;
}

/**
 * Per-cycle state for the `areas` asked in one cycle: areas close together
 * share one discovery read and each reads its own circle out of it, a circle
 * and a channel are each read once, every row is parsed once, and `fetches`
 * counts the requests made.
 */
export function createContext(areas = []) {
  const context = { fetches: 0, groups: new Map(), offers: new WeakMap() };
  for (const group of groupAreas(areas)) for (const area of group.members) context.groups.set(area, group);
  const circles = memoCycle((key, circle, radius, options) => discovery(circle, radius, { ...options, context }));
  context.circle = (circle, radius, options) => circles(circleKey(circle, radius), circle, radius, options);
  context.channel = memoCycle((id, options) => fetchPages("products", { channelId: id }, { ...options, context }));
  return context;
}

const discovery = ({ latitude, longitude }, radius, options) =>
  fetchPages(
    "products/discover",
    { latitude: String(latitude), longitude: String(longitude), radius: String(radius), orderby: "distance", order: "asc" },
    options,
  );

/**
 * The discovery read of `area`: the rows of its group's shared read inside it,
 * or its own read when its group is that one circle or a shared row cannot be
 * placed. A failed shared read fails it, without a read of its own: a failing
 * site is not asked again.
 */
async function discover(area, options) {
  const { context } = options;
  const own = () => (context ? context.circle(area, area.radius, options) : discovery(area, area.radius, options));
  const group = context?.groups.get(area);
  if (!group || group.members.every((m) => circleKey(m, m.radius) === circleKey(area, area.radius))) return own();
  const read = await context.circle(group, Math.ceil((group.radius + SHARED_MARGIN_KM) * 1000) / 1000, options);
  read.points ??= read.rows.map(rowPoint);
  if (!read.points.every(Boolean)) return own();
  return { rows: read.rows.filter((_, i) => distanceKm(area, read.points[i]) <= area.radius), complete: read.complete };
}

/**
 * A row's offer, without its area's prefix, read once per time zone in a
 * cycle; a malformed live row's error is kept too, so it fails exactly the
 * areas holding that row.
 */
function readOffer(row, zone, now, cache) {
  if (!row || typeof row !== "object") return null;
  let byZone = cache.get(row);
  if (!byZone) cache.set(row, (byZone = new Map()));
  if (!byZone.has(zone)) {
    try {
      byZone.set(zone, { offer: offerFromRow(row, { now, timezone: zone, prefix: "" }) });
    } catch (error) {
      byZone.set(zone, { error });
    }
  }
  const { offer, error } = byZone.get(zone);
  if (error) throw error;
  return offer;
}

/**
 * `channels` are the vendor channel ids already known: the caller keeps them
 * from an earlier answer's `values`. With a cycle's `context` the answer is
 * the one the area's own requests would give, read from requests it shares.
 */
export async function availability(shop, _target, { channels: known = [], context, now = Date.now(), fetchImpl = fetch } = {}) {
  const prefix = statePrefix(shop);
  const options = { context, fetchImpl, now };
  // Deliberately unfiltered: a valid zero-stock row resets the restock baseline.
  const reads = [await discover(shop, options)];
  const channels = new Set(known);
  // Channels are only ever added, never dropped: an unknown channel id answers
  // 200 with an empty list, the same as an active channel that sold out, so its
  // absence from discovery proves nothing. Forgetting one loses its restocks.
  for (const row of reads[0].rows) {
    if (row?.__typename !== "Channel") continue;
    const id = channelId(row.id);
    if (id !== null) channels.add(id);
  }
  for (const id of [...channels].sort()) {
    reads.push(await (context ? context.channel(id, options) : fetchPages("products", { channelId: id }, options)));
  }

  // Many areas read the same rows in one cycle: let the process serve others between them.
  await new Promise((resolve) => setImmediate(resolve));
  const cache = context?.offers ?? new WeakMap();
  const offers = new Map();
  for (const { rows } of reads) {
    for (const row of rows) {
      const offer = readOffer(row, shop.timezone, now, cache);
      if (offer) offers.set(prefix + offer.stateKey, { ...offer, stateKey: prefix + offer.stateKey });
    }
  }
  const items = [...offers.values()].sort(
    (a, b) => a.pickupDate.localeCompare(b.pickupDate) || a.pickupWindow.localeCompare(b.pickupWindow) || a.id.localeCompare(b.id),
  );
  const values = { [`${prefix}|channels`]: [...channels].sort() };
  for (const offer of items) values[offer.stateKey] = offer.stock;
  const answer = { status: "ok", kind, prefix, baselineKey: `${prefix}|baseline`, items, values };
  // A listing that changed while it was read may have skipped a row: its absence proves nothing.
  if (reads.some((read) => !read.complete))
    Object.assign(answer, { coverage: "partial", coverageDetail: "the listing changed while it was read" });
  return answer;
}
