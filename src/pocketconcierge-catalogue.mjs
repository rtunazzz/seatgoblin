// Pocket Concierge read-only catalogue for tools/ops.mjs. Anonymous guest
// queries; never routed through availabilitySearch's secret sibling or any
// signed-in call.
import {
  availabilityTarget,
  invalid,
  notFound,
  nullableText,
  presentText,
  providerFailure,
  providerSchema,
  record,
} from "./operations-contract.mjs";
import { fmtClock, inWindow } from "./time.mjs";
import {
  courseFields,
  dateSeats,
  ENDPOINT,
  numericId,
  projectSeats,
  requestHeaders,
  RESTAURANT,
  SLOTS_QUERY,
  timezone,
} from "./pocketconcierge-client.mjs";

const PROPERTIES_QUERY = `query SearchProperties {
  areas {
    id
    name
  }
  cuisines {
    id
    name
  }
}`;

const CATALOGUE_QUERY = `query searchVenues($areaIds: [ID!], $cuisines: [ID!], $keyword: String, $pagination: PaginationInput) {
  venuesSearch(paginationInput: $pagination, areaIds: $areaIds, cuisines: $cuisines, keyword: $keyword) {
    collection {
      id
      name
      blurb
      address { prefecture { id name } town { name } }
      area { id name }
      cuisines { id name }
      priceRanges { min max serviceType }
      isPublished
      limitedScopeUrlHash
    }
    metadata { totalCount totalPages }
  }
}`;

const DETAIL_QUERY = `query PartialVenueWithCourses($id: ID!) {
  venue(id: $id) {
    id
    name
    blurb
    address { prefecture { id name } town { name } }
    area { id name }
    cuisines { id name }
    priceRanges { min max serviceType }
    isPublished
    limitedScopeUrlHash
    addressHidden
    businessHours
    holidays
    localizedAddress
    latitude
    longitude
    nearestStations
    phoneNumber
    websiteUrl
    courses { id name fixedPrice costPerGuest serviceType summary }
  }
}`;

const CATALOGUE_PAGE = 50;
// A limited-scope venue is addressed by this hash, which has no public page.
const SCOPE_HASH = /^[0-9a-f]{64}$/;
const SEARCH_LIMITATION = `Only one page of up to ${CATALOGUE_PAGE} Pocket Concierge venues is returned per call; continue with --page. Absence from search does not prove a venue does not exist.`;
const UNPUBLISHED_LIMITATION =
  "Unpublished venues are returned with a limitedScopeHash and a null url. They have no public page, and the watcher cannot select one by hash: a numeric id is accepted, and availability reads do not check the published flag.";
const AVAILABILITY_LIMITATION = "Only public availability is read; secret seats need a signed-in session and are not included.";

// A requested list that is absent or malformed is a schema error; null is empty.
function list(value) {
  if (!Array.isArray(value) && value !== null) throw providerSchema();
  return value ?? [];
}

function decimal(value) {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw providerSchema();
  return value;
}

function count(value) {
  if (!Number.isInteger(value) || value < 0) throw providerSchema();
  return value;
}

// An id/name pair. Absent is null; present means valid.
function label(value) {
  if (value == null) return null;
  const id = numericId(value?.id);
  const name = presentText(value?.name);
  if (!id || !name) throw providerSchema();
  return { id, name };
}

function entry(value) {
  const item = label(value);
  if (!item) throw providerSchema();
  return item;
}

function projectCourse(value) {
  const id = record(value) ? numericId(value.id) : null;
  const fields = id ? courseFields(value) : null;
  if (!fields) throw providerSchema();
  return { id, ...fields };
}

function projectVenue(venue, { detail = false } = {}) {
  if (!record(venue)) throw providerSchema();
  const id = numericId(venue.id);
  const hash = presentText(venue.limitedScopeUrlHash);
  if (!id || (venue.limitedScopeUrlHash != null && !SCOPE_HASH.test(hash))) throw providerSchema();
  if (venue.isPublished != null && typeof venue.isPublished !== "boolean") throw providerSchema();
  const published = venue.isPublished === true;
  const address = venue.address ?? {};
  const town = address.town ?? {};
  if (!record(address) || !record(town)) throw providerSchema();
  return {
    id,
    name: nullableText(venue.name),
    url: published ? `https://www.pocket-concierge.jp/restaurants/${id}` : null,
    published,
    limitedScopeHash: hash,
    area: label(venue.area)?.name ?? null,
    region: label(address.prefecture)?.name ?? null,
    locality: nullableText(town.name),
    cuisines: list(venue.cuisines).map((item) => entry(item).name),
    priceRanges: list(venue.priceRanges).map((item) => {
      if (!record(item)) throw providerSchema();
      const serviceType = presentText(item.serviceType);
      if (!serviceType) throw providerSchema();
      return { min: decimal(item.min), max: decimal(item.max), serviceType };
    }),
    ...(detail
      ? {
          blurb: nullableText(venue.blurb),
          address: nullableText(venue.localizedAddress),
          latitude: decimal(venue.latitude),
          longitude: decimal(venue.longitude),
          phoneNumber: nullableText(venue.phoneNumber),
          businessHours: nullableText(venue.businessHours),
          holidays: nullableText(venue.holidays),
          nearestStations: list(venue.nearestStations).map((item) => {
            const station = presentText(item);
            if (!station) throw providerSchema();
            return station;
          }),
          websiteUrl: nullableText(venue.websiteUrl),
          courses: list(venue.courses).map(projectCourse),
        }
      : {}),
  };
}

// Venue reads share the watcher's Japanese locale: course ids are per locale,
// so an English detail would name courses the watcher's availability never shows.
async function guest(query, variables, { language = "ja" } = {}) {
  let res;
  try {
    res = await fetch(ENDPOINT, {
      method: "POST",
      headers: { ...requestHeaders(undefined, { csrf: false }), "accept-language": language },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw providerFailure();
  }
  // A block (403), a rate limit (429) and an upstream error are all failures.
  if (!res.ok) throw providerFailure();
  const body = await res.json().catch(() => null);
  if (!record(body)) throw providerSchema();
  if (body.errors != null) {
    if (!Array.isArray(body.errors) || !body.errors.length) throw providerSchema();
    if (body.errors.some((error) => error?.extensions?.code === "NOT_FOUND_ERROR")) throw notFound();
    throw providerFailure();
  }
  if (!record(body.data)) throw providerSchema();
  return body.data;
}

// `--id` takes a numeric id or a limited-scope hash; `--url` only the public
// form, because an unpublished venue has no URL to paste.
function venueKey({ id, url }) {
  if (id !== undefined) {
    const value = id.trim();
    if (!/^\d+$/.test(value) && !SCOPE_HASH.test(value)) {
      throw invalid("--id must be a Pocket Concierge venue id or limited-scope hash");
    }
    return value;
  }
  const match = RESTAURANT.exec(String(url).trim());
  if (!match) throw invalid("--url must be a Pocket Concierge restaurant URL");
  return match[1];
}

function filterValues(value, flag) {
  const values = [...new Set([].concat(value ?? []).map((item) => String(item).trim()))].filter(Boolean);
  if (value !== undefined && !values.length) throw invalid(`--${flag} must not be empty`);
  return values;
}

// Areas and cuisines are ids, the same in every locale. A non-numeric value is
// resolved against the English property list by exact name, case-insensitively.
async function filterIds(areas, cuisines) {
  if ([...areas, ...cuisines].every((value) => /^\d+$/.test(value))) return { areaIds: areas, cuisines };
  const data = await guest(PROPERTIES_QUERY, undefined, { language: "en" });
  if (!Array.isArray(data.areas) || !Array.isArray(data.cuisines)) throw providerSchema();
  const options = { area: data.areas.map(entry), cuisine: data.cuisines.map(entry) };
  const resolve = (flag, value) => {
    const matches = options[flag].filter((option) => option.name.toLowerCase() === value.toLowerCase());
    if (matches.length !== 1) throw invalid(`--${flag} must be a Pocket Concierge id or exact name`);
    return matches[0].id;
  };
  return { areaIds: areas.map((value) => resolve("area", value)), cuisines: cuisines.map((value) => resolve("cuisine", value)) };
}

async function searchCatalogue(args) {
  if (args.query !== undefined && !args.query.trim()) throw invalid("--query must not be empty");
  if (args.page !== undefined && !/^[1-9]\d{0,3}$/.test(args.page)) throw invalid("--page must be a positive page number");
  const page = Number(args.page ?? 1);
  const { areaIds, cuisines } = await filterIds(filterValues(args.area, "area"), filterValues(args.cuisine, "cuisine"));
  const search = (
    await guest(CATALOGUE_QUERY, {
      pagination: { page, limit: CATALOGUE_PAGE },
      keyword: args.query?.trim() || undefined,
      areaIds: areaIds.length ? areaIds : undefined,
      cuisines: cuisines.length ? cuisines : undefined,
    })
  ).venuesSearch;
  if (!record(search)) throw providerSchema();
  const collection = list(search.collection);
  // A page longer than the limit asked for is not truncated: nothing says
  // which records a next page would then skip.
  if (collection.length > CATALOGUE_PAGE) throw providerSchema();
  const venues = collection.map((item) => projectVenue(item));
  if (!record(search.metadata)) throw providerSchema();
  // The requested page is the authority: metadata.currentPage is neither
  // requested nor trusted.
  const totalPages = count(search.metadata.totalPages);
  return {
    venues,
    count: venues.length,
    page,
    limit: CATALOGUE_PAGE,
    totalCount: count(search.metadata.totalCount),
    totalPages,
    hasMore: page < totalPages,
    limitations: [SEARCH_LIMITATION, UNPUBLISHED_LIMITATION],
  };
}

async function getCatalogueVenue(args) {
  const data = await guest(DETAIL_QUERY, { id: venueKey(args) });
  if (!record(data.venue)) throw providerSchema();
  return { venue: projectVenue(data.venue, { detail: true }) };
}

async function catalogueAvailability(args) {
  // The public session query has only been verified with a numeric venue id.
  if (args.id !== undefined && !/^\d+$/.test(args.id.trim())) {
    throw invalid("--id must be a numeric Pocket Concierge venue id");
  }
  const id = venueKey(args);
  const partySize = availabilityTarget(args).partySize;
  const url = `https://www.pocket-concierge.jp/restaurants/${id}`;

  const sessions = (await guest(SLOTS_QUERY, { id, date: args.date }))?.availabilitySearch;
  if (!Array.isArray(sessions)) throw providerSchema();
  const seats = dateSeats(sessions, args.date);
  const courseNames = new Map(seats.map((seat) => [`${seat.start.epoch}|${seat.course.id}`, seat.course.name]));
  const slots = projectSeats(seats, { partySize, url })
    .filter((slot) => inWindow(args, slot.seconds))
    .map((slot) => ({
      date: args.date,
      time: fmtClock(slot.seconds),
      timezone,
      epoch: slot.epoch,
      course: courseNames.get(`${slot.epoch}|${slot.course}`),
      courseId: slot.course,
      mode: slot.mode,
      price: slot.price,
      cancellationFee: null,
      url,
    }));
  return { date: args.date, party: partySize, slots };
}

/** Read-only handlers in the shape `src/operations.mjs` registers per provider. */
export const operations = {
  "venues.search": {
    options: { query: "string", area: "string[]", cuisine: "string[]", page: "string" },
    limitations: [SEARCH_LIMITATION, UNPUBLISHED_LIMITATION],
    run: searchCatalogue,
  },
  "venues.get": {
    options: { id: "string", url: "string" },
    oneOf: ["id", "url"],
    limitations: [UNPUBLISHED_LIMITATION],
    run: getCatalogueVenue,
  },
  "availability.search": {
    options: { id: "string", url: "string", date: "string", party: "string", after: "string", before: "string" },
    required: ["date", "party"],
    oneOf: ["id", "url"],
    limitations: [AVAILABILITY_LIMITATION],
    run: catalogueAvailability,
  },
};
