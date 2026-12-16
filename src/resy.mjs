// Resy client. Availability and booking are plain HTTP: /4/find, /3/details,
// /3/book. The public client key is only an app identifier, so it can be
// overridden when Resy rotates it.
import { loadSession as readSession } from "./auth.mjs";
import { memoAsync, memoCycle, rateLimitError, USER_AGENT } from "./http.mjs";
import {
  ambiguous,
  availabilityDisabled,
  availabilityIncomplete,
  availabilityTarget,
  invalid,
  lookupLimited,
  notFound,
  OperationError,
  presentText,
  providerSchema,
  record,
} from "./operations-contract.mjs";
import { inWindow, isCalendarDate, slotTime, validClock, validTimezone } from "./time.mjs";

export const label = "Resy";
export const hosts = /(^|\.)resy\.com$/i;
export const features = { link: true };
export const currency = "USD";
// The account page route from Resy's own bundle.
export const reservationsUrl = "https://resy.com/account/reservations";
export const signIn = "credentials";

const API = "https://api.resy.com";
const PUBLIC_KEY = "VbWk7s3L4KiK5fzlO7JD3Q5EYolJI7n5";
const NAME = "resy";
const URL_SHOP = /^https:\/\/resy\.com\/(?:cities\/([^/]+)\/)?venues\/([^/?#]+)/;

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Resy venue id or URL)");
  const value = String(raw.shop).trim();
  if (/^\d+$/.test(value)) return { shop: value };
  const match = URL_SHOP.exec(value);
  if (!match) throw new Error(`shop "${raw.shop}" is not a Resy venue id or URL`);
  const id = /[?&]venue_id=(\d+)/.exec(value)?.[1];
  return { shop: id || match[2], ...(!id && { slug: match[2] }), ...(match[1] && { city: match[1] }) };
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
    ...(session?.token && { "x-resy-auth-token": session.token, "x-resy-universal-auth": session.token }),
  };
}

async function call(path, { method = "GET", query, form, json, session } = {}) {
  const url = new URL(path, API);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value != null) url.searchParams.set(key, String(value));
  }
  const res = await fetch(url, {
    method,
    headers: {
      ...headers(session),
      ...(form && { "content-type": "application/x-www-form-urlencoded" }),
      ...(json && { "content-type": "application/json" }),
    },
    body: form ? new URLSearchParams(form) : json ? JSON.stringify(json) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  if (res.status === 401 || res.status === 419 || res.status === 403) {
    throw Object.assign(new Error(`Resy rejected the session (HTTP ${res.status})`), { auth: true, status: res.status });
  }
  if (res.status === 429) throw rateLimitError("Resy", res, 300_000);
  const raw = await res.text();
  let body = null;
  try {
    body = JSON.parse(raw);
  } catch {
    // Error statuses still retain their HTTP classification below.
  }
  if (!res.ok) {
    const message = typeof body?.message === "string" ? `: ${body.message}` : "";
    const err = new Error(`Resy HTTP ${res.status}${message}`);
    err.status = res.status;
    throw err;
  }
  if (body === null) throw providerSchema();
  return body;
}

const SEARCH_LIMIT = 20;
const SEARCH_LIMITATION = "Only the first 20 Resy search hits are available; this endpoint has no verified cursor.";
const SLUG_LOOKUP_LIMITATION =
  "Exact slugs use bounded search; a full page without an exact match is inconclusive because direct slug detail is unsupported.";

function optionalText(value) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw providerSchema();
  return value;
}

function resyId(venue) {
  const id = venue?.id?.resy ?? venue?.id;
  return typeof id === "number" || typeof id === "string" ? String(id) : null;
}

function projectVenue(venue, { detail = false } = {}) {
  if (!record(venue)) throw providerSchema();
  const id = resyId(venue);
  const slug = presentText(venue.url_slug);
  const city = presentText(venue.location?.url_slug);
  const cuisine = detail ? venue.type : venue.cuisines ?? venue.cuisine;
  const priceRange = detail ? venue.price_range_id : venue.price_range;
  return {
    id,
    slug,
    name: presentText(venue.name),
    url: id || slug ? shopUrl({ shop: id || slug, slug, city }) : null,
    timezone: presentText(detail ? venue.locale?.time_zone : venue.location?.time_zone),
    city,
    locality: presentText(venue.location?.locality),
    region: presentText(venue.location?.region),
    country: presentText(venue.location?.country),
    neighborhood: presentText(venue.location?.neighborhood),
    cuisines: Array.isArray(cuisine) ? cuisine.filter((item) => typeof item === "string") : presentText(cuisine) ? [cuisine] : null,
    priceRange: typeof priceRange === "number" && Number.isFinite(priceRange) ? priceRange : null,
  };
}

async function searchHits(query) {
  const body = await call("/3/venuesearch/search", {
    method: "POST",
    json: { query, per_page: SEARCH_LIMIT },
  });
  if (!Array.isArray(body?.search?.hits)) throw providerSchema();
  for (const hit of body.search.hits) {
    if (!record(hit)) throw providerSchema();
  }
  return body.search.hits;
}

async function exactSlugHit(slug) {
  const hits = await searchHits(slug);
  // A hit without a usable slug may be the venue itself, so neither its absence
  // nor a full page proves anything.
  if (hits.some((item) => !presentText(item.url_slug))) throw providerSchema();
  const matches = hits.filter((item) => item.url_slug === slug);
  if (matches.length > 1) throw ambiguous();
  if (matches.length === 1) {
    if (!resyId(matches[0])) throw providerSchema();
    return matches[0];
  }
  if (hits.length >= SEARCH_LIMIT) throw lookupLimited(SEARCH_LIMIT);
  return null;
}

// A slug's venue id, resolved once per process by concurrent jobs alike; a failed lookup is asked again.
const slugId = memoAsync(async (slug) => {
  const hit = await exactSlugHit(slug);
  if (!hit) throw notFound();
  return resyId(hit);
});

function venueId(shop) {
  return /^\d+$/.test(shop.shop) ? shop.shop : slugId(shop.slug || shop.shop);
}

async function searchVenues(query) {
  const venues = (await searchHits(query)).slice(0, SEARCH_LIMIT).map((hit) => projectVenue(hit));
  return { venues, count: venues.length, limit: SEARCH_LIMIT, limitations: [SEARCH_LIMITATION] };
}

async function getVenue(shop) {
  if (!/^\d+$/.test(shop.shop)) {
    const hit = await exactSlugHit(shop.slug || shop.shop);
    return hit ? projectVenue(hit) : null;
  }
  let body;
  try {
    body = await call("/3/venue", { query: { id: shop.shop } });
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
  if (body?.venue === null) return null;
  const venue = record(body) && Object.hasOwn(body, "venue") ? body.venue : body;
  if (!record(venue) || resyId(venue) !== shop.shop) throw providerSchema();
  return projectVenue(venue, { detail: true });
}

function fee(value) {
  if (value == null) return null;
  if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) return value;
  if (!record(value)) throw providerSchema();
  const projected = {};
  for (const key of ["amount", "currency", "display"]) {
    const item = value[key];
    if (item == null) continue;
    const valid = key === "amount"
      ? typeof item === "string" || (typeof item === "number" && Number.isFinite(item))
      : typeof item === "string";
    if (!valid) throw providerSchema();
    projected[key] = item;
  }
  return projected;
}

function feeNote(value) {
  if (!record(value)) return value;
  return value.display ?? value.amount ?? null;
}

export function availabilitySlots(venues, { partySize, timezone, url }) {
  if (!Array.isArray(venues)) throw providerSchema();
  const slots = [];
  for (const entry of venues) {
    if (!record(entry) || !record(entry.venue) || !Array.isArray(entry.slots)) throw providerSchema();
    const venue = entry.venue;
    const location = venue.location ?? {};
    if (!record(location)) throw providerSchema();
    const venueZone = optionalText(location.time_zone);
    const zone = venueZone || timezone;
    if (!validTimezone(zone)) throw providerSchema();
    const venueSlug = optionalText(venue.url_slug);
    const city = optionalText(location.url_slug);
    for (const slot of entry.slots) {
      if (!record(slot) || !record(slot.date) || typeof slot.date.start !== "string") throw providerSchema();
      const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}):(\d{2})$/.exec(slot.date.start);
      const date = match?.[1];
      const hhmm = match?.[2];
      if (!match || !isCalendarDate(date) || !validClock(hhmm) || Number(match[3]) > 59) throw providerSchema();

      const size = slot.size ?? {};
      if (!record(size)) throw providerSchema();
      for (const key of ["min", "max"]) {
        const bound = size[key];
        if (bound != null && !Number.isInteger(bound)) throw providerSchema();
      }
      const payment = slot.payment ?? {};
      const config = slot.config ?? {};
      if (!record(payment) || !record(config)) throw providerSchema();
      const price = fee(payment.deposit_fee);
      const cancellationFee = fee(payment.cancellation_fee);
      const displayedFee = feeNote(cancellationFee ?? price);
      const course = optionalText(config.type);
      const configToken = optionalText(config.token);
      const configId = config.id ?? null;
      if (configId !== null && typeof configId !== "string" && !Number.isFinite(configId)) throw providerSchema();
      if (Number.isInteger(size.min) && partySize < size.min) continue;
      if (Number.isInteger(size.max) && partySize > size.max) continue;
      slots.push({
        date,
        time: hhmm,
        timezone: zone,
        ...slotTime(date, hhmm, zone),
        meal: null,
        course,
        mode: "instant",
        price,
        cancellationFee,
        note: [course, displayedFee != null ? `fee ${displayedFee}` : null]
          .filter(Boolean)
          .join(" · ") || null,
        url: shopUrl({ ...url, ...(venueSlug && { slug: venueSlug }), ...(city && { city }) }),
        configToken,
        configId,
      });
    }
  }
  return slots.sort((a, b) => a.epoch - b.epoch);
}

function find(shop, id, date) {
  return call("/4/find", { query: { lat: 0, long: 0, day: date, party_size: shop.partySize, venue_id: id } });
}

/**
 * Per-cycle state: one find per venue, date and party, however the venue's
 * link was written or its fallback time zone picked; each reads it alone.
 */
export function createContext() {
  return { find: memoCycle((key, shop, id, date) => find(shop, id, date)) };
}

async function findVenues(shop, target, context) {
  const id = await venueId(shop);
  const body = await (context ? context.find(`${id}\0${target.date}\0${shop.partySize}`, shop, id, target.date) : find(shop, id, target.date));
  if (!Array.isArray(body?.results?.venues)) throw providerSchema();
  for (const entry of body.results.venues) {
    if (!record(entry) || !record(entry.venue)) throw availabilityIncomplete();
    if (entry.slots !== null && !Array.isArray(entry.slots)) throw availabilityIncomplete();
  }
  return body.results.venues;
}

export async function availability(shop, target, { context } = {}) {
  const venues = await findVenues(shop, target, context);
  if (venues.some((entry) => entry.slots === null)) return { status: "disabled", slots: [] };
  return {
    status: "ok",
    slots: availabilitySlots(venues, {
      partySize: shop.partySize,
      timezone: shop.timezone,
      url: shop,
    }),
  };
}

export async function availabilityDetails(shop, target) {
  const venues = await findVenues(shop, target);
  if (venues.some((entry) => entry.slots === null)) throw availabilityDisabled();
  const slots = availabilitySlots(venues, { partySize: shop.partySize, url: shop })
    .filter((slot) => inWindow(target, slot.seconds))
    .map((slot) => ({
      date: slot.date,
      time: slot.time,
      timezone: slot.timezone,
      epoch: slot.epoch,
      course: slot.course,
      mode: slot.mode,
      price: slot.price,
      cancellationFee: slot.cancellationFee,
      url: slot.url,
    }));
  return { date: target.date, party: shop.partySize, slots };
}

// `--id` is a numeric venue id, `--slug` a venue slug, and `--url` a venue URL the watcher accepts.
function venueIdentity(args) {
  try {
    if (args.id !== undefined) {
      if (!/^\d+$/.test(args.id)) throw invalid("--id must be a numeric Resy venue id");
      return parseShop({ shop: args.id });
    }
    if (args.slug !== undefined) {
      if (!/^[a-z0-9][a-z0-9-]*$/i.test(args.slug)) throw invalid("--slug must be a Resy venue slug");
      return parseShop({ shop: `https://resy.com/venues/${args.slug}` });
    }
    return parseShop({ shop: args.url });
  } catch (err) {
    if (err instanceof OperationError) throw err;
    throw invalid("invalid Resy venue selector");
  }
}

/** Read-only handlers in the shape `src/operations.mjs` routes per provider. */
export const operations = {
  "venues.search": {
    options: { query: "string" },
    required: ["query"],
    limitations: [SEARCH_LIMITATION],
    run(args) {
      if (!args.query.trim()) throw invalid("--query must not be empty");
      return searchVenues(args.query.trim());
    },
  },
  "venues.get": {
    options: { id: "string", slug: "string", url: "string" },
    oneOf: ["id", "slug", "url"],
    limitations: [SLUG_LOOKUP_LIMITATION],
    async run(args) {
      const venue = await getVenue(venueIdentity(args));
      if (!venue) throw notFound();
      return { venue };
    },
  },
  "availability.search": {
    options: { id: "string", slug: "string", url: "string", date: "string", party: "string", after: "string", before: "string" },
    required: ["date", "party"],
    oneOf: ["id", "slug", "url"],
    run: (args) => availabilityDetails({ ...venueIdentity(args), partySize: Number(args.party) }, availabilityTarget(args)),
  },
};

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

export async function prepare(shop, slot, { session }) {
  if (!session?.token) throw Object.assign(new Error("Resy session is missing"), { auth: true });

  let configToken = slot.configToken;
  if (!configToken) {
    const body = await find(shop, await venueId(shop), slot.date);
    const match = availabilitySlots(body?.results?.venues, {
      partySize: shop.partySize,
      timezone: shop.timezone,
      url: shop,
    }).find((item) => item.epoch === slot.epoch);
    if (!match) throw Object.assign(new Error("that Resy slot is gone"), { code: "SLOT_GONE" });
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
  if (!prepared.bookToken) {
    throw Object.assign(new Error("Resy details did not return a book token"), { code: "PRE_CONFIRM" });
  }
  const payment = prepared.payment;
  const form = { book_token: prepared.bookToken, source_id: "resy.com-venue-details" };
  if (payment?.config?.type !== "free" && payment?.config?.type !== undefined) {
    const id = process.env.RESY_PAYMENT_METHOD_ID;
    if (!id) {
      throw Object.assign(new Error("Resy wants a payment method; set RESY_PAYMENT_METHOD_ID to your saved card id"), { code: "PRE_CONFIRM" });
    }
    form.struct_payment_method = JSON.stringify({ id: Number(id) });
  }
  const body = await call("/3/book", { method: "POST", form, session });
  // A 200 without a reservation is not a confirmation: the booking may still be pending.
  const rawId = body?.reservation_id;
  const id = typeof rawId === "string" ? rawId.trim() : rawId;
  if (!((typeof id === "number" && Number.isSafeInteger(id) && id > 0) || (typeof id === "string" && id))) {
    throw new Error("Resy did not return a reservation id");
  }
  return { status: "booked", reservation: { id } };
}

// Resy book tokens expire on their own; there is no hold to release.
export const booking = { prepare, confirm, loadSession, login, needsSession: true };