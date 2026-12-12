// TableCheck timetable and v2 hub clients. Read-only; never posts a reservation.
import { httpError, memoAsync, rateLimitError, readJson, USER_AGENT, XHR_ACCEPT } from "./http.mjs";
import { epochCandidates, fmtClock, inWindow, isCalendarDate, localParts, parseClock, validTimezone } from "./time.mjs";
import {
  availabilityDisabled,
  availabilityIncomplete,
  availabilityTarget,
  decodeCursor,
  encodeCursor,
  invalid,
  notFound,
  nullableText,
  providerFailure,
  providerSchema,
  record,
  unsupported,
} from "./operations-contract.mjs";

export function shopUrl(shop, locale = "en") {
  return `https://www.tablecheck.com/${locale}/shops/${shop}/reserve`;
}

export function hubShopUrl(shop, locale = "en") {
  return `https://www.tablecheck.com/${locale}/${shop}/reserve/landing`;
}

export function menuItemsUrl(shop, locale, date, partySize) {
  const qs = new URLSearchParams({ num_people: String(partySize), date, duration: "", service_category_id: "" });
  return `https://www.tablecheck.com/${locale}/shops/${shop}/menu_items?${qs}`;
}

export function timetableUrl(shop, locale, date, partySize) {
  const qs = new URLSearchParams({
    "reservation[start_date]": date,
    "reservation[num_people_adult]": String(partySize),
  });
  return `https://www.tablecheck.com/${locale}/shops/${shop}/available/timetable?${qs}`;
}

/**
 * Fetch the weekly timetable containing `date`.
 * Returns { status, slots } where slots is keyed "YYYY-MM-DD" -> { <epoch>: slot }.
 * `status: "disabled"` means online booking is off for that shop/party size.
 */
export async function fetchTimetable({ shop, locale, date, partySize, timeoutMs = 20000 }) {
  const res = await fetch(timetableUrl(shop, locale, date, partySize), {
    headers: {
      "User-Agent": USER_AGENT,
      Accept: XHR_ACCEPT,
      "X-Requested-With": "XMLHttpRequest",
      Referer: shopUrl(shop, locale),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await readJson(res, "TableCheck timetable");
  if (body?.status === "disabled") return { status: "disabled", slots: {} };
  if (!body?.data?.slots || typeof body.data.slots !== "object") {
    throw new Error("unexpected timetable payload");
  }
  return { status: "ok", slots: body.data.slots };
}

/** Every `available: true` slot (not request-only) for one date. */
export function openSlots(slots, date) {
  const day = slots[date] || {};
  return Object.entries(day)
    .filter(([, slot]) => slot?.available === true)
    .map(([epoch, slot]) => ({
      epoch: Number(epoch),
      seconds: slot.seconds,
      meal: slot.meal || null,
    }))
    .sort((a, b) => a.epoch - b.epoch);
}

const HUB_API = "https://production.tablecheck.com/v2/hub/availability_calendar_v2";
const evidenceText = (value) => String(value ?? "").slice(0, 4000);

export function createTableCheckContext() {
  return { metadata: new Map(), requests: new Map(), responses: new Map(), groups: new Map(), tail: Promise.resolve(), blocked: null };
}

async function hubJson(res, label, request) {
  const text = await res.text();
  const evidence = { request, response: { status: res.status, body: evidenceText(text) } };
  if (res.status === 429) throw Object.assign(rateLimitError(label, res, 60_000), { evidence });
  if (!res.ok) throw Object.assign(httpError(label, res), { evidence });
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error(`unexpected ${label} payload`), { evidence });
  }
}

async function loadHubInspection(shop, timeoutMs) {
  const locale = shop.locale || "en";
  const slug = shop.shop.toLowerCase();
  const request = { url: `https://production.tablecheck.com/v2/shops/${encodeURIComponent(slug)}?${new URLSearchParams({ locale })}` };
  let res;
  let body;
  try {
    res = await fetch(request.url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = await hubJson(res, "shop metadata", request);
    if (!Array.isArray(body?.shops)) throw new Error("unexpected shop metadata payload");
    const metadata = body.shops.find((entry) => entry?.slug?.toLowerCase() === slug);
    if (!metadata) throw Object.assign(new Error("shop metadata did not contain the requested shop"), { code: "SHOP_MISSING" });
    if (metadata.booking_page_mode === "both") {
      return { unsupported: 'TableCheck booking_page_mode "both" is not supported' };
    }
    if (metadata.booking_page_mode !== "v2") return null;
    if (typeof metadata._id !== "string" || !metadata._id || typeof metadata.time_zone !== "string") {
      throw new Error("v2 shop metadata is missing its stable id or timezone");
    }
    if (!validTimezone(metadata.time_zone)) throw new Error(`v2 shop metadata has unknown timezone "${metadata.time_zone}"`);
    return { id: metadata._id, timeZone: metadata.time_zone };
  } catch (err) {
    err.evidence ||= { request, response: res && body !== undefined ? { status: res.status, body: evidenceText(JSON.stringify(body)) } : null };
    throw err;
  }
}

// Positive capability inspections survive cycles. Negative results live only in
// the current check context, so a metadata outage or shop migration is retried.
const hubInspection = memoAsync((key, shop, timeoutMs) => loadHubInspection(shop, timeoutMs), {
  keep: (value) => Boolean(value?.id),
});

function inspectHub(shop, timeoutMs, context) {
  const key = `${shop.locale || "en"}:${shop.shop.toLowerCase()}`;
  if (!context.metadata.has(key)) context.metadata.set(key, hubInspection(key, shop, timeoutMs));
  return context.metadata.get(key);
}

function hubEpoch(stamp, date, timeZone) {
  const iso = typeof stamp === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/.test(stamp);
  const ms = iso ? Date.parse(stamp) : NaN;
  if (!Number.isFinite(ms) || ms % 1000 !== 0 || localParts(ms, timeZone).date !== date) {
    throw new Error(`invalid v2 hub slot timestamp "${stamp}" for ${date}`);
  }
  return ms / 1000;
}

function normalizeCalendar(body, metadata) {
  const calendar = body?.availability_calendar;
  if (!record(calendar) || calendar.type !== "success") {
    throw new Error(`v2 hub availability returned ${calendar?.type ? `type "${calendar.type}"` : "an unknown response"}`);
  }
  if (calendar.time_zone !== metadata.timeZone || !record(calendar.data) || !Array.isArray(calendar.closed_dates)) {
    throw new Error("unexpected v2 hub availability payload");
  }
  if (calendar.alternate_timeslots !== undefined && !record(calendar.alternate_timeslots)) {
    throw new Error("unexpected v2 hub alternate_timeslots");
  }

  const closed = new Set(calendar.closed_dates);
  if (closed.size !== calendar.closed_dates.length || [...closed].some((date) => !isCalendarDate(date))) {
    throw new Error("unexpected v2 hub closed_dates");
  }
  const dates = new Map();
  const names = new Set([...Object.keys(calendar.data), ...Object.keys(calendar.alternate_timeslots || {}), ...closed]);
  for (const date of names) {
    if (!isCalendarDate(date)) throw new Error(`invalid v2 hub local date "${date}"`);
    const day = calendar.data[date];
    if (day !== undefined && !record(day)) throw new Error(`malformed v2 hub slots for ${date}`);
    const alternate = calendar.alternate_timeslots?.[date];
    if (alternate !== undefined && !Array.isArray(alternate)) throw new Error(`malformed v2 hub alternate_timeslots for ${date}`);
    const fragment = { present: day !== undefined, closed: closed.has(date), normal: new Map(), alternate: new Set() };

    for (const [stamp, slot] of Object.entries(day || {})) {
      if (!record(slot) || typeof slot.is_available !== "boolean") {
        throw new Error(`malformed v2 hub slot at "${stamp}"`);
      }
      fragment.normal.set(hubEpoch(stamp, date, metadata.timeZone), slot.is_available);
    }
    for (const stamp of alternate || []) {
      const epoch = hubEpoch(stamp, date, metadata.timeZone);
      if (fragment.normal.get(epoch) === false) throw new Error(`contradictory v2 hub normal/alternate slot at "${stamp}"`);
      fragment.alternate.add(epoch);
    }
    if (fragment.closed && ([...fragment.normal.values()].some(Boolean) || fragment.alternate.size)) {
      throw new Error(`v2 hub closed date ${date} contains available slots`);
    }
    dates.set(date, fragment);
  }
  return dates;
}

function groupKey(shop, metadata) {
  return `${metadata.id}\0${shop.locale || "en"}\0${shop.partySize}`;
}

function readEvidence(context, group, date) {
  const merged = { present: false, closed: false, normal: new Map(), alternate: new Set() };
  for (const key of context.groups.get(group) || []) {
    const fragment = context.responses.get(key).get(date);
    if (!fragment) continue;
    merged.present ||= fragment.present;
    merged.closed ||= fragment.closed;
    for (const [epoch, available] of fragment.normal) {
      if (merged.normal.has(epoch) && merged.normal.get(epoch) !== available) {
        throw new Error(`conflicting v2 hub responses for ${date} at epoch ${epoch}`);
      }
      if (!available && merged.alternate.has(epoch)) {
        throw new Error(`contradictory v2 hub normal/alternate slot at epoch ${epoch}`);
      }
      merged.normal.set(epoch, available);
    }
    for (const epoch of fragment.alternate) {
      if (merged.normal.get(epoch) === false) throw new Error(`contradictory v2 hub normal/alternate slot at epoch ${epoch}`);
      merged.alternate.add(epoch);
    }
  }
  if (merged.closed && ([...merged.normal.values()].some(Boolean) || merged.alternate.size)) {
    throw new Error(`v2 hub closed date ${date} contains available slots`);
  }
  return merged;
}

function requestCalendar(context, shop, metadata, anchor, targetDate, cover, timeoutMs) {
  const startAt = new Date(anchor).toISOString();
  const key = `${groupKey(shop, metadata)}\0${startAt}`;
  if (context.responses.has(key)) return Promise.resolve(context.responses.get(key));
  if (context.requests.has(key)) return context.requests.get(key);

  const request = {
    url: HUB_API,
    body: { shop_id: metadata.id, locale: shop.locale || "en", start_at: startAt, num_people: shop.partySize },
  };
  const pending = context.tail.then(async () => {
    // Recheck the target, not just this exact key: another queued response may
    // have supplied the same local-time fragments for this date while waiting.
    const covered = readEvidence(context, groupKey(shop, metadata), targetDate);
    if (covered.closed || (cover.length && cover.every((epoch) => covered.normal.has(epoch))) || (!cover.length && covered.present)) {
      return null;
    }
    if (context.responses.has(key)) return context.responses.get(key);
    if (context.requests.has(key)) return context.requests.get(key);
    if (context.blocked) throw context.blocked;
    context.requests.set(key, pending);
    let res;
    let body;
    try {
      res = await fetch(HUB_API, {
        method: "POST",
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "application/json",
          "Content-Type": "application/json",
          Referer: hubShopUrl(shop.shop, shop.locale),
        },
        body: JSON.stringify(request.body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      body = await hubJson(res, "v2 hub availability", request);
      const dates = normalizeCalendar(body, metadata);
      context.responses.set(key, dates);
      const group = groupKey(shop, metadata);
      if (!context.groups.has(group)) context.groups.set(group, new Set());
      context.groups.get(group).add(key);
      return dates;
    } catch (err) {
      err.hubDetected = true;
      if (err.retryAfterMs) context.blocked = err;
      err.evidence ||= { request, response: res && body !== undefined ? { status: res.status, body: evidenceText(JSON.stringify(body)) } : null };
      throw err;
    }
  });
  context.tail = pending.catch(() => {});
  return pending;
}

function hubPlan(target, timeZone) {
  const after = target.after === undefined ? 0 : parseClock(target.after);
  const before = target.before === undefined ? 86_400 : parseClock(target.before);
  const expected = [];
  let nonexistent = 0;
  for (let seconds = after; seconds < before; seconds += 1800) {
    const candidates = epochCandidates(target.date, fmtClock(seconds), timeZone);
    if (!candidates.length) nonexistent++;
    expected.push(...candidates.map((ms) => ms / 1000));
  }
  expected.sort((a, b) => a - b);

  // A window between grid points or across a spring gap still needs a read for
  // its first valid instant; nonexistent wall times are never used as anchors.
  let starts = expected;
  if (!starts.length) {
    for (let seconds = after; seconds < before; seconds += 60) {
      const candidates = epochCandidates(target.date, fmtClock(seconds), timeZone);
      if (candidates.length) {
        starts = candidates.map((ms) => ms / 1000);
        break;
      }
    }
  }
  const plan = [];
  let i = 0;
  while (i < starts.length) {
    const anchor = starts[i] * 1000 + 7_200_000;
    const cover = [];
    while (i < expected.length && expected[i] <= anchor / 1000 + 7_200) cover.push(expected[i++]);
    if (!expected.length) i++;
    if (!plan.some((item) => item.anchor === anchor)) plan.push({ anchor, cover });
  }
  return { expected, nonexistent, plan };
}

/** Monitor a disabled legacy shop only when public metadata positively says v2. */
export async function fetchHubAvailability(shop, target, { timeoutMs = 20000, context = createTableCheckContext() } = {}) {
  const metadata = await inspectHub(shop, timeoutMs, context);
  if (!metadata) return { status: "disabled", slots: [] };
  if (metadata.unsupported) {
    return { status: "unsupported", slots: [], coverage: "unknown", diagnostics: [metadata.unsupported] };
  }

  const diagnostics = [];
  if (shop.filter?.meal?.length) diagnostics.push("TableCheck v2 hub availability does not expose meal service; remove filter.meal");
  if (shop.course || shop.booking?.courseId) diagnostics.push("TableCheck v2 hub availability does not support course/menu selection");
  if (shop.timezone && shop.timezone !== metadata.timeZone) {
    diagnostics.push(`TableCheck v2 shop timezone ${metadata.timeZone} differs from configured timezone ${shop.timezone}`);
  }
  const url = hubShopUrl(shop.shop, shop.locale);
  if (diagnostics.length) return { status: "unsupported", source: "v2", url, slots: [], coverage: "unknown", diagnostics };

  const group = groupKey(shop, metadata);
  const { expected, nonexistent, plan } = hubPlan(target, metadata.timeZone);
  const notes = ["off-grid and alternate availability is not exhaustive"];
  if (nonexistent) notes.push(`${nonexistent} requested wall time(s) do not exist in ${metadata.timeZone}`);

  for (const item of plan) {
    // Recheck all validated fragments after every queued response: one response
    // commonly covers the same local times on many dates.
    const before = readEvidence(context, group, target.date);
    if (before.closed || (item.cover.length && item.cover.every((epoch) => before.normal.has(epoch))) || (!item.cover.length && before.present)) {
      continue;
    }
    await requestCalendar(context, shop, metadata, item.anchor, target.date, item.cover, timeoutMs);
    const after = readEvidence(context, group, target.date);
    if (!after.present && !after.closed) {
      notes.push(`target date ${target.date} remained omitted after one target-specific request`);
      break;
    }
  }

  const evidence = readEvidence(context, group, target.date);
  const positive = new Map();
  for (const [epoch, available] of evidence.normal) if (available) positive.set(epoch, true);
  for (const epoch of evidence.alternate) positive.set(epoch, true);
  const slots = [...positive.keys()]
    .map((epoch) => ({ epoch, seconds: localParts(epoch * 1000, metadata.timeZone).seconds }))
    .filter((slot) => inWindow(target, slot.seconds))
    .sort((a, b) => a.epoch - b.epoch)
    .map(({ epoch, seconds }) => ({ epoch, seconds, meal: null, bookingSupported: false, url }));
  const missing = expected.filter((epoch) => !evidence.normal.has(epoch)).length;
  if (missing && !notes.some((note) => note.startsWith("target date"))) notes.push(`${missing} requested normal time(s) had no response`);
  return { status: "ok", source: "v2", url, timeZone: metadata.timeZone, slots, coverage: "partial", coverageDetail: notes.join("; ") };
}

// --- read-only catalogue (tools/ops.mjs) -----------------------------------
// Anonymous v2 catalogue reads. They use the public shop search and shop
// detail only: no timetable, hub calendar, hold, cookie, or signed-in request.

const CATALOGUE = "https://production.tablecheck.com/v2";
// The storefront searches one public universe. A venue outside it is absent
// from search but still resolves by slug, so a search miss proves nothing.
const SHOP_UNIVERSE = "57e0b91744aea12988000001";
const SEARCH_PAGE = 100;
const SLUG = /^[a-z0-9][a-z0-9-]*$/;

const SEARCH_LIMITATION = `Only one page of up to ${SEARCH_PAGE} TableCheck venues is returned per call; continue with --cursor, which is opaque and valid only for the same filters.`;
const CATALOGUE_LIMITATION =
  "Search covers TableCheck's public catalogue only, so absence from search does not prove a venue does not exist. venues get resolves a venue by slug, also one outside the catalogue, which it reports with inCatalogue false.";
const FILTER_LIMITATION =
  "The only filters are --cuisine (TableCheck cuisine keys such as sushi, which cannot be listed; a key is sent as given and an unknown key is not checked) and --lat, --lon and --radius (metres) together. There is no area, name or budget filter.";
const AVAILABILITY_LIMITATION =
  "Read anonymously: the legacy timetable, or the verified v2 hub when legacy booking is disabled. Hub slots are monitoring-only with partial coverage, so a hub answer without a slot is incomplete rather than empty.";
// One list for `providers list` and for every search answer, empty or not.
const SEARCH_LIMITATIONS = [SEARCH_LIMITATION, CATALOGUE_LIMITATION, FILTER_LIMITATION];

// A client error is a failed request when the transport, the HTTP status or a
// rate limit caused it, and an invalid response when the client rejected what
// it read.
function catalogueError(err) {
  const transport = err instanceof TypeError || err.name === "TimeoutError" || err.name === "AbortError";
  return err.status !== undefined || transport ? providerFailure() : providerSchema();
}

async function catalogue(path) {
  try {
    return await hubJson(
      await fetch(`${CATALOGUE}/${path}`, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(20000),
      }),
      "catalogue",
      { url: path },
    );
  } catch (err) {
    throw catalogueError(err);
  }
}

// A list: absent or null reads as empty, and another type is an invalid response.
function list(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw providerSchema();
  return value;
}

// A budget, which the API writes as decimal text, or a distance.
function amount(value) {
  const item = typeof value === "string" && /^\d+(\.\d+)?$/.test(value) ? Number(value) : value;
  if (item != null && !Number.isFinite(item)) throw providerSchema();
  return item ?? null;
}

function strings(value) {
  return list(value).map((item) => {
    if (!nullableText(item)) throw providerSchema();
    return item;
  });
}

// Names by locale. A locale without a translation has nothing to read; a
// translation of another type, or a locale named twice, is invalid.
function names(value) {
  const byLocale = {};
  for (const item of list(value)) {
    if (!record(item) || typeof item.locale !== "string" || !item.locale || Object.hasOwn(byLocale, item.locale)) throw providerSchema();
    const translation = nullableText(item.translation);
    if (translation) byLocale[item.locale] = translation;
  }
  return byLocale;
}

// The venue name in the requested locale, else the venue's own, else the first one.
function named(value, locale, fallbackLocale) {
  const all = names(value);
  return all[locale] ?? (fallbackLocale ? all[fallbackLocale] : undefined) ?? Object.values(all)[0] ?? null;
}

function coordinates(value) {
  const point = value ?? {};
  if (!record(point)) throw providerSchema();
  const latitude = amount(point.lat);
  const longitude = amount(point.lon);
  if ((latitude !== null && Math.abs(latitude) > 90) || (longitude !== null && Math.abs(longitude) > 180)) {
    throw providerSchema();
  }
  return { latitude, longitude };
}

function address(value) {
  if (value == null) return null;
  if (!record(value)) throw providerSchema();
  return {
    country: nullableText(value.country),
    region: nullableText(value.region),
    locality: nullableText(value.city),
    street: nullableText(value.street),
    street2: nullableText(value.street2),
    postalCode: nullableText(value.postal_code),
  };
}

// The page a guest reserves on. A v1 storefront reserves at /shops/<slug>/reserve and a v2 one at the landing page.
function venueUrl(slug, mode, locale) {
  if (mode === "v2") return hubShopUrl(slug, locale);
  return mode === "v1" ? shopUrl(slug, locale) : null;
}

function projectVenue(shop, { locale, detail = false } = {}) {
  if (!record(shop)) throw providerSchema();
  const slug = nullableText(shop.slug);
  if (!slug || !SLUG.test(slug)) throw providerSchema();
  const mode = nullableText(shop.booking_page_mode);
  if (!mode) throw providerSchema();
  const venue = {
    id: nullableText(shop._id),
    slug,
    name: named(shop.name_translations, locale, nullableText(shop.default_locale)),
    names: names(shop.name_translations),
    url: venueUrl(slug, mode, locale),
    timezone: nullableText(shop.time_zone),
    cuisines: strings(shop.cuisines),
    tags: strings(shop.tags),
    ...coordinates(shop.geocode),
    budget: {
      currency: nullableText(shop.currency),
      dinner: { min: amount(shop.budget_dinner_min), average: amount(shop.budget_dinner_avg), max: amount(shop.budget_dinner_max) },
      lunch: { min: amount(shop.budget_lunch_min), average: amount(shop.budget_lunch_avg), max: amount(shop.budget_lunch_max) },
    },
    bookingPageMode: mode,
    ...(shop.distance !== undefined && { distance: amount(shop.distance) }),
  };
  if (!detail) return venue;
  return {
    ...venue,
    inCatalogue: shop.shop_universe_ids == null ? null : strings(shop.shop_universe_ids).includes(SHOP_UNIVERSE),
    country: nullableText(shop.country),
    address: address(shop.address),
    altAddress: address(shop.alt_address),
    phone: nullableText(shop.phone),
    websiteUrl: nullableText(shop.url),
    description: named(shop.content_body_translations, locale, nullableText(shop.default_locale)),
    stations: list(shop.stations).map((item) => {
      if (!record(item)) throw providerSchema();
      return { name: named(item.name_translations, locale), distance: amount(item.distance) };
    }),
    serviceCategories: list(shop.service_categories).map((item) => {
      if (!record(item) || !nullableText(item.id)) throw providerSchema();
      return { id: item.id, names: names(item.name_translations) };
    }),
  };
}

function cuisines(values) {
  const keys = [...new Set([].concat(values ?? []).map((value) => String(value).trim()))];
  if (keys.some((key) => !/^[a-z0-9][a-z0-9-]*$/.test(key))) throw invalid("--cuisine must be a TableCheck cuisine key such as sushi");
  return keys;
}

// The filters a cursor is bound to, written one way: cuisine keys sorted, and
// the location as its numbers. A search that gives the same filters in another
// order or spelling continues with it.
const cursorFilters = (keys, geo) => ({
  cuisines: [...keys].sort(),
  geo: geo && { lat: String(Number(geo.lat)), lon: String(Number(geo.lon)), radius: String(Number(geo.radius)) },
});

// A location filter is the caller's coordinates and radius. TableCheck ignores
// its area parameters, and a radius without coordinates is not a verified request.
function location({ lat, lon, radius }) {
  const given = [lat, lon, radius].filter((value) => value !== undefined).length;
  if (!given) return null;
  if (given !== 3) throw invalid("--lat, --lon and --radius are required together");
  const decimal = /^-?\d{1,3}(\.\d+)?$/;
  if (!decimal.test(lat) || Math.abs(Number(lat)) > 90) throw invalid("--lat must be a latitude between -90 and 90");
  if (!decimal.test(lon) || Math.abs(Number(lon)) > 180) throw invalid("--lon must be a longitude between -180 and 180");
  if (!/^\d{1,7}$/.test(radius) || Number(radius) < 1) throw invalid("--radius must be a distance in metres, a positive integer");
  return { lat, lon, radius };
}

async function searchCatalogue(args) {
  const geo = location(args);
  const keys = cuisines(args.cuisine);
  // A cursor is refused before any request unless this search repeats the filters it was issued for.
  const bound = cursorFilters(keys, geo);
  const after = args.cursor === undefined ? null : decodeCursor(args.cursor, bound);
  const query = new URLSearchParams({
    shop_universe_id: SHOP_UNIVERSE,
    service_mode: "dining",
    venue_type: "tc",
    per_page: String(SEARCH_PAGE),
    include_ids: "true",
  });
  for (const key of keys) query.append("cuisines[]", key);
  if (geo) {
    query.set("geo_latitude", geo.lat);
    query.set("geo_longitude", geo.lon);
    query.set("geo_distance", geo.radius);
  }
  if (after !== null) query.set("search_after", after);

  const body = await catalogue(`shop_search?${query}`);
  if (!record(body) || !Array.isArray(body.shops) || !record(body.meta)) throw providerSchema();
  // A longer page is not truncated: nothing says which records the next page would skip.
  if (body.shops.length > SEARCH_PAGE) throw providerSchema();
  const venues = body.shops.map((shop) => projectVenue(shop, { locale: "en" }));
  const totalCount = amount(body.meta.record_count);
  const cursor = nullableText(body.meta.search_after);
  if (!Number.isInteger(totalCount) || typeof body.meta.last_page !== "boolean") throw providerSchema();
  const hasMore = !body.meta.last_page;
  // A page that promises more without a cursor cannot be continued.
  if (hasMore && !cursor) throw providerSchema();
  return {
    venues,
    count: venues.length,
    limit: SEARCH_PAGE,
    totalCount,
    hasMore,
    nextCursor: hasMore ? encodeCursor(bound, cursor) : null,
    limitations: SEARCH_LIMITATIONS,
  };
}

// `--slug` is a bare shop slug; `--url` is a shop URL the watcher accepts, and its locale is kept.
function venueSelector(args, parseShop) {
  if (args.slug !== undefined) {
    const slug = args.slug.trim().toLowerCase();
    if (!SLUG.test(slug)) throw invalid("--slug must be a TableCheck shop slug");
    return { shop: slug, locale: "en" };
  }
  try {
    const parsed = parseShop({ shop: args.url.trim() });
    return { shop: parsed.shop, locale: parsed.locale || "en" };
  } catch {
    throw invalid("--url must be a TableCheck shop URL");
  }
}

async function getVenue(args, parseShop) {
  const selector = venueSelector(args, parseShop);
  const body = await catalogue(`shops/${encodeURIComponent(selector.shop)}?${new URLSearchParams({ locale: selector.locale })}`);
  if (!record(body) || !Array.isArray(body.shops)) throw providerSchema();
  // An unknown slug answers an empty page. A page that names other venues, or the venue twice, is not that answer.
  const matches = body.shops.filter((shop) => typeof shop?.slug === "string" && shop.slug.toLowerCase() === selector.shop);
  if (matches.length !== 1) throw body.shops.length ? providerSchema() : notFound();
  if (body.shops.length !== 1) throw providerSchema();
  return { venue: projectVenue(matches[0], { locale: selector.locale, detail: true }) };
}

// The requested date's bookable timetable slots. A slot that cannot be read may
// be a real seat, so it is not skipped.
function timetableSlots(slots, date) {
  const day = slots[date];
  if (!record(day)) throw providerSchema();
  return openSlots(slots, date)
    .map((slot) => {
      if (!Number.isInteger(slot.epoch) || !Number.isInteger(slot.seconds) || slot.seconds < 0 || slot.seconds >= 86_400) {
        throw providerSchema();
      }
      if (slot.meal !== null && typeof slot.meal !== "string") throw providerSchema();
      return slot;
    })
    .sort((a, b) => a.epoch - b.epoch);
}

async function searchAvailability(args, parseShop) {
  const shop = { ...venueSelector(args, parseShop), partySize: Number(args.party) };
  const target = availabilityTarget(args);
  const url = shopUrl(shop.shop, shop.locale);

  let legacy;
  let hub;
  try {
    legacy = await fetchTimetable({ shop: shop.shop, locale: shop.locale, date: target.date, partySize: shop.partySize });
    // The same order the watcher reads in: only a disabled legacy shop goes to the v2 hub.
    hub = legacy.status === "disabled" ? await fetchHubAvailability(shop, target) : null;
  } catch (err) {
    if (err.code === "SHOP_MISSING") throw notFound();
    throw catalogueError(err);
  }

  let source;
  let slots;
  if (hub) {
    if (hub.status === "disabled") throw availabilityDisabled();
    if (hub.status === "unsupported") throw unsupported("tablecheck", "availability.search");
    if (hub.status !== "ok" || hub.coverage !== "partial") throw providerSchema();
    // The hub does not establish exhaustive coverage, so its empty answer is not an empty day.
    if (!hub.slots.length) throw availabilityIncomplete();
    source = "hub";
    slots = hub.slots;
  } else {
    if (legacy.status !== "ok") throw providerSchema();
    // A timetable that does not list the date has not answered for it: a
    // rolling window can hide the date.
    if (!Object.hasOwn(legacy.slots, target.date)) throw availabilityIncomplete();
    source = "timetable";
    slots = timetableSlots(legacy.slots, target.date);
  }

  return {
    date: target.date,
    party: shop.partySize,
    source,
    coverage: source === "hub" ? "partial" : "full",
    slots: slots
      .filter((slot) => inWindow(target, slot.seconds))
      .map((slot) => ({
        date: target.date,
        time: fmtClock(slot.seconds),
        // The timetable does not name the shop's timezone; the hub reports the one it validated.
        timezone: hub?.timeZone ?? null,
        epoch: slot.epoch,
        course: null,
        mode: "instant",
        price: null,
        cancellationFee: null,
        meal: hub ? null : slot.meal,
        url: hub ? hub.url : url,
      })),
  };
}

/** Read-only handlers in the shape `src/operations.mjs` registers per provider. */
export function operations({ parseShop }) {
  return {
    "venues.search": {
      options: { cuisine: "string[]", lat: "string", lon: "string", radius: "string", cursor: "string" },
      limitations: SEARCH_LIMITATIONS,
      run: searchCatalogue,
    },
    "venues.get": {
      options: { slug: "string", url: "string" },
      oneOf: ["slug", "url"],
      limitations: [CATALOGUE_LIMITATION],
      run: (args) => getVenue(args, parseShop),
    },
    "availability.search": {
      options: { slug: "string", url: "string", date: "string", party: "string", after: "string", before: "string" },
      required: ["date", "party"],
      oneOf: ["slug", "url"],
      limitations: [AVAILABILITY_LIMITATION],
      run: (args) => searchAvailability(args, parseShop),
    },
  };
}
