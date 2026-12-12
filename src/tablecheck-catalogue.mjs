// TableCheck read-only catalogue for tools/ops.mjs. Anonymous v2 catalogue
// reads use the public shop search and shop detail only: no hub calendar, hold,
// cookie, or signed-in request.
import { USER_AGENT } from "./http.mjs";
import { fmtClock, inWindow } from "./time.mjs";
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
import { fetchTimetable, openSlots, parseShop, reserveUrl } from "./tablecheck-client.mjs";
import { fetchHubAvailability, hubJson, hubShopUrl } from "./tablecheck-hub.mjs";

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
  return mode === "v1" ? reserveUrl(slug, locale) : null;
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
function venueSelector(args) {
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

async function getVenue(args) {
  const selector = venueSelector(args);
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

async function searchAvailability(args) {
  const shop = { ...venueSelector(args), partySize: Number(args.party) };
  const target = availabilityTarget(args);
  const url = reserveUrl(shop.shop, shop.locale);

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

/** Read-only handlers in the shape `src/operations.mjs` routes per provider. */
export const operations = {
  "venues.search": {
    options: { cuisine: "string[]", lat: "string", lon: "string", radius: "string", cursor: "string" },
    limitations: SEARCH_LIMITATIONS,
    run: searchCatalogue,
  },
  "venues.get": {
    options: { slug: "string", url: "string" },
    oneOf: ["slug", "url"],
    limitations: [CATALOGUE_LIMITATION],
    run: getVenue,
  },
  "availability.search": {
    options: { slug: "string", url: "string", date: "string", party: "string", after: "string", before: "string" },
    required: ["date", "party"],
    oneOf: ["slug", "url"],
    limitations: [AVAILABILITY_LIMITATION],
    run: searchAvailability,
  },
};
