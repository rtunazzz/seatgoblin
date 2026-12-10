// Pocket Concierge availability and booking. Anonymous GraphQL reads;
// userLogin + availabilitySearch/secretAvailabilitySearch + reservationCreate
// for the signed-in flow. No browser.
import { absorbCookies, clearSession, cookieHeader, loadSession as readSession, saveSession } from "./auth.mjs";
import {
  invalid,
  notFound,
  providerFailure,
  providerSchema,
  validClock,
  validDate,
} from "./operations-contract.mjs";
import { fmtClock, localParts, parseClock } from "./time.mjs";

const ENDPOINT = "https://www.pocket-concierge.jp/graphql";
const HOME = "https://www.pocket-concierge.jp/";
const RESTAURANT = /^https:\/\/www\.pocket-concierge\.jp\/(?:(?:ja|en)\/)?restaurants\/(\d+)\/?$/;
const NAME = "pocketconcierge";
// Pocket Concierge publishes Japan time, and every venue is in Japan.
const TIMEZONE = "Asia/Tokyo";
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Reservation windows, so a party size outside a slot's range is filtered here
// rather than advertised as bookable.
const SLOTS_QUERY = `query Slots($id: ID!, $date: ISO8601Date!) {
  availabilitySearch(venueId: $id, date: $date) {
    __typename
    ... on ReservableAvailability {
      id
      startTime
      endTime
      seatingType
      minPartySize
      maxPartySize
      course { id name serviceType fixedPrice costPerGuest }
    }
    ... on WaitlistableAvailability {
      startTime
      endTime
      minPartySize
      maxPartySize
      course { id name serviceType fixedPrice costPerGuest }
    }
  }
}`;

const SECRET_QUERY = `query Secret($id: ID!) {
  secretAvailabilitySearch(venueId: $id) {
    __typename
    ... on ReservableAvailability {
      id
      startTime
      endTime
      seatingType
      minPartySize
      maxPartySize
      secretSeatExpiration
      course { id name serviceType fixedPrice costPerGuest }
    }
  }
}`;

const CARDS_QUERY = `query Cards($includeExpired: Boolean) {
  creditCardSearch(includeExpired: $includeExpired) {
    id cardBrand cardExpiryMonth cardExpiryYear cardLast4 defaultCard cardInUse
  }
}`;

const TERMS_QUERY = `query Terms($id: ID!) {
  venue(id: $id) { id name reservationTerms realTimeBooking }
}`;

const LOGIN = `mutation login($email: String!, $password: String!) {
  userLogin(email: $email, password: $password) {
    credentials { accessToken uid tokenType expiry client }
  }
}`;

const CREATE = `mutation createReservation($input: ReservationCreateInput!) {
  reservationCreate(input: $input) {
    clientMutationId
    reservation { id }
  }
}`;

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Pocket Concierge restaurant URL or id)");
  const value = String(raw.shop).trim();
  const id = /^\d+$/.test(value) ? value : RESTAURANT.exec(value)?.[1];
  if (!id) throw new Error(`shop "${raw.shop}" is not a Pocket Concierge restaurant URL or id`);
  return {
    shop: id,
    url: `https://www.pocket-concierge.jp/restaurants/${id}`,
    ...(raw.course ? { course: String(raw.course) } : {}),
  };
}

export function shopUrl(shop) {
  return shop.url;
}

function requestHeaders(session, { csrf = true, authOrigin = true } = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "accept-language": "ja",
    origin: "https://www.pocket-concierge.jp",
    "user-agent": USER_AGENT,
  };
  if (authOrigin) headers["x-auth-origin"] = "GUEST_ORIGIN";
  if (session?.cookies && Object.keys(session.cookies).length) headers.cookie = cookieHeader(session.cookies);
  if (csrf && session?.csrf) headers["x-csrf-token"] = session.csrf;
  if (session?.credentials) {
    headers["access-token"] = session.credentials.accessToken;
    headers.uid = session.credentials.uid;
    headers["token-type"] = session.credentials.tokenType;
    headers.expiry = String(session.credentials.expiry);
    headers.client = session.credentials.client;
  }
  return headers;
}

async function graphql(query, variables, { session, dir, csrf = true, authOrigin = true } = {}) {
  const headers = requestHeaders(session, { csrf, authOrigin });
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(20000),
  });

  if (session) {
    const before = cookieHeader(session.cookies);
    absorbCookies(res, session.cookies);
    if (dir && cookieHeader(session.cookies) !== before) saveSession(dir, NAME, session);
  }

  if (res.status === 401 || res.status === 403) {
    const err = new Error(`Pocket Concierge rejected the session (HTTP ${res.status})`);
    err.auth = true;
    throw err;
  }
  if (res.status === 429) {
    const err = new Error("rate limited by Pocket Concierge (429)");
    err.retryAfterMs = 600_000;
    throw err;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const body = await res.json().catch(() => null);
  if (body?.errors?.length) {
    const message = body.errors[0]?.message ?? "unknown error";
    const err = new Error(`Pocket Concierge: ${message}`);
    if (/unauthori[sz]ed|invalid login|expired|sign in/i.test(message)) err.auth = true;
    throw err;
  }
  return body?.data;
}

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

// A session time is a full timestamp with its offset, and a real one: Date
// would read 2026-02-30 as March 2. The offset has the range ISO 8601 and
// Date.parse accept, an hour from 00 to 23 and a minute from 00 to 59. The wall
// clock is read back from the epoch in the venue's timezone, so epoch and time
// cannot disagree.
function sessionStart(startTime) {
  const parts = typeof startTime === "string" && TIMESTAMP.exec(startTime);
  if (!parts) return null;
  const [year, month, day, hour, minute, second = "0", fraction = "", sign, offsetHour = "0", offsetMinute = "0"] = parts.slice(1);
  const [y, mo, d, h, mi, s, oh, om] = [year, month, day, hour, minute, second, offsetHour, offsetMinute].map(Number);
  // The written fields, the fraction included, are set on one instant, so an
  // impossible one shows up as another field. Only the first three fraction
  // digits are milliseconds, as Date reads them: the whole fraction as a
  // number would round .9999999999 up into the next second, at midnight into
  // the next day. The offset is applied to that same instant afterwards.
  const wall = new Date(0);
  wall.setUTCFullYear(y, mo - 1, d);
  wall.setUTCHours(h, mi, s, Number(fraction.slice(0, 3).padEnd(3, "0")));
  if (
    wall.getUTCFullYear() !== y ||
    wall.getUTCMonth() !== mo - 1 ||
    wall.getUTCDate() !== d ||
    wall.getUTCHours() !== h ||
    wall.getUTCMinutes() !== mi ||
    wall.getUTCSeconds() !== s ||
    oh > 23 ||
    om > 59
  ) {
    return null;
  }
  const offset = (sign === "-" ? -1 : 1) * (oh * 60 + om) * 60_000;
  const epoch = wall.getTime() - offset;
  return { epoch: Math.floor(epoch / 1000), ...localParts(epoch, TIMEZONE) };
}

const NO_COURSE = Object.freeze({ id: null, name: null, serviceType: null, price: null });

// A session's course: null fields when the seat is sold without one. A present
// course needs a numeric id.
function sessionCourse(value) {
  if (value === null || value === undefined) return NO_COURSE;
  const id = record(value) ? numericId(value.id) : null;
  const fields = id ? courseFields(value) : null;
  return fields && { id, ...fields };
}

const SESSION_TYPES = ["ReservableAvailability", "WaitlistableAvailability"];

// A session both parsers accept: a known type, integer party bounds, a real
// start time and a well-formed course. seatingType is a string on a reservable
// seat; the query does not ask a waitlist seat for one, so it may be absent.
function sessionSeat(session) {
  if (!record(session) || !SESSION_TYPES.includes(session.__typename)) return null;
  if (![session.minPartySize, session.maxPartySize].every(Number.isInteger)) return null;
  if (session.seatingType !== null && session.seatingType !== undefined && typeof session.seatingType !== "string") return null;
  const start = sessionStart(session.startTime);
  const course = sessionCourse(session.course);
  return start && course && { session, start, course };
}

function projectSeats(seats, { partySize, course, url }) {
  return seats
    .filter((seat) => seat.session.minPartySize <= partySize && partySize <= seat.session.maxPartySize)
    .filter((seat) => !course || seat.course.id === String(course))
    .map(({ session, start, course }) => ({
      epoch: start.epoch,
      seconds: start.seconds,
      meal: course.serviceType ? course.serviceType.toLowerCase() : null,
      mode: session.__typename === "ReservableAvailability" ? "instant" : "waitlist",
      note: [course.name, session.seatingType].filter(Boolean).join(" · ") || null,
      course: course.id,
      price: course.price,
      url,
    }))
    .sort((a, b) => a.epoch - b.epoch);
}

// Every session answered for a requested date. A session that cannot be read
// may be a real seat, so neither the watcher nor the CLI skips it. A session
// that starts on another local date than the one requested is refused the same
// way: the caller names the date of every slot it reports, so the session
// would be reported under a date that is not its own.
function dateSeats(sessions, date) {
  const seats = sessions.map(sessionSeat);
  if (seats.some((seat) => !seat || seat.start.date !== date)) throw providerSchema();
  return seats;
}

/** Map sessions to slots; the course filter is optional, the party filter is not. */
export function availabilitySlots(sessions, { partySize, course, url, date }) {
  return projectSeats(dateSeats(sessions, date), { partySize, course, url });
}

export async function availability(shop, target) {
  const sessions = (await graphql(SLOTS_QUERY, { id: shop.shop, date: target.date }))?.availabilitySearch;
  if (!Array.isArray(sessions)) throw new Error("unexpected availability payload");
  return {
    status: "ok",
    slots: availabilitySlots(sessions, {
      date: target.date,
      partySize: shop.partySize,
      course: shop.course,
      url: shop.url,
    }),
  };
}

// --- read-only catalogue (tools/ops.mjs) ----------------------------------
// Anonymous guest queries. Never route these through availabilitySearch's
// secret sibling or any signed-in call.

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
export const SEARCH_LIMITATION = `Only one page of up to ${CATALOGUE_PAGE} Pocket Concierge venues is returned per call; continue with --page. Absence from search does not prove a venue does not exist.`;
export const UNPUBLISHED_LIMITATION =
  "Unpublished venues are returned with a limitedScopeHash and a null url. They have no public page, and the watcher cannot select one by hash: a numeric id is accepted, and availability reads do not check the published flag.";
export const AVAILABILITY_LIMITATION =
  "Only public availability is read; secret seats need a signed-in session and are not included.";

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" && value ? value : null;
}

// A projected text field: absent, null or empty reads as null, and a present
// value of another type is a schema error.
function projectedText(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw providerSchema();
  return value || null;
}

// A requested list that is absent or malformed is a schema error; null is empty.
function list(value) {
  if (!Array.isArray(value) && value !== null) throw providerSchema();
  return value ?? [];
}

function decimal(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) throw providerSchema();
  return value;
}

function count(value) {
  if (!Number.isInteger(value) || value < 0) throw providerSchema();
  return value;
}

function numericId(value) {
  return typeof value === "string" && /^\d+$/.test(value) ? value : null;
}

// An id/name pair. Absent is null; present means valid.
function label(value) {
  if (value === null || value === undefined) return null;
  const id = numericId(value?.id);
  const name = text(value?.name);
  if (!id || !name) throw providerSchema();
  return { id, name };
}

function entry(value) {
  const item = label(value);
  if (!item) throw providerSchema();
  return item;
}

const INVALID = Symbol();

// A nullable field: null when absent, the value when it has the given type.
function optional(value, type) {
  if (value === null || value === undefined) return null;
  return typeof value === type && (type !== "number" || Number.isFinite(value)) ? value : INVALID;
}

// The nullable fields of a course. Every one is checked, used or not: a present
// name or service type is a string, and a present price a finite number.
function courseFields(value) {
  const fields = {
    name: optional(value.name, "string"),
    serviceType: optional(value.serviceType, "string"),
    fixedPrice: optional(value.fixedPrice, "number"),
    costPerGuest: optional(value.costPerGuest, "number"),
  };
  if (Object.values(fields).includes(INVALID)) return null;
  const price = fields.fixedPrice ?? fields.costPerGuest;
  return { name: text(fields.name), serviceType: text(fields.serviceType), price: price > 0 ? price : null };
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
  const hash = text(venue.limitedScopeUrlHash);
  if (!id || (venue.limitedScopeUrlHash != null && !SCOPE_HASH.test(hash))) throw providerSchema();
  if (venue.isPublished != null && typeof venue.isPublished !== "boolean") throw providerSchema();
  const published = venue.isPublished === true;
  const address = venue.address ?? {};
  const town = address.town ?? {};
  if (!record(address) || !record(town)) throw providerSchema();
  return {
    id,
    name: projectedText(venue.name),
    url: published ? `https://www.pocket-concierge.jp/restaurants/${id}` : null,
    published,
    limitedScopeHash: hash,
    area: label(venue.area)?.name ?? null,
    region: label(address.prefecture)?.name ?? null,
    locality: projectedText(town.name),
    cuisines: list(venue.cuisines).map((item) => entry(item).name),
    priceRanges: list(venue.priceRanges).map((item) => {
      if (!record(item)) throw providerSchema();
      const serviceType = text(item.serviceType);
      if (!serviceType) throw providerSchema();
      return { min: decimal(item.min), max: decimal(item.max), serviceType };
    }),
    ...(detail
      ? {
          blurb: projectedText(venue.blurb),
          address: projectedText(venue.localizedAddress),
          latitude: decimal(venue.latitude),
          longitude: decimal(venue.longitude),
          phoneNumber: projectedText(venue.phoneNumber),
          businessHours: projectedText(venue.businessHours),
          holidays: projectedText(venue.holidays),
          nearestStations: list(venue.nearestStations).map((item) => {
            const station = text(item);
            if (!station) throw providerSchema();
            return station;
          }),
          websiteUrl: projectedText(venue.websiteUrl),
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
  if (body.errors !== null && body.errors !== undefined) {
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
  const search = (await guest(CATALOGUE_QUERY, {
    pagination: { page, limit: CATALOGUE_PAGE },
    keyword: args.query?.trim() || undefined,
    areaIds: areaIds.length ? areaIds : undefined,
    cuisines: cuisines.length ? cuisines : undefined,
  })).venuesSearch;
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
  if (!validDate(args.date)) throw invalid("--date must be a real date in YYYY-MM-DD form");
  if (!/^\d+$/.test(args.party ?? "") || Number(args.party) < 1 || Number(args.party) > 20) {
    throw invalid("--party must be an integer from 1 to 20");
  }
  for (const key of ["after", "before"]) {
    if (args[key] !== undefined && !validClock(args[key])) throw invalid(`--${key} must be HH:MM`);
  }
  if (args.after && args.before && args.after >= args.before) throw invalid("--after must be earlier than --before");
  const partySize = Number(args.party);
  const url = `https://www.pocket-concierge.jp/restaurants/${id}`;

  const sessions = (await guest(SLOTS_QUERY, { id, date: args.date }))?.availabilitySearch;
  if (!Array.isArray(sessions)) throw providerSchema();
  const seats = dateSeats(sessions, args.date);
  const courseNames = new Map(seats.map((seat) => [`${seat.start.epoch}|${seat.course.id}`, seat.course.name]));
  const slots = projectSeats(seats, { partySize, url })
    .filter((slot) => args.after === undefined || slot.seconds >= parseClock(args.after))
    .filter((slot) => args.before === undefined || slot.seconds < parseClock(args.before))
    .map((slot) => ({
      date: args.date,
      time: fmtClock(slot.seconds),
      timezone: TIMEZONE,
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

// --- signed-in flow -------------------------------------------------------

export function loadSession(dir) {
  const session = readSession(dir, NAME);
  if (!session?.credentials) return null;
  const expiry = Number(session.credentials.expiry);
  // devise-token-auth returns an absolute Unix expiry in seconds.
  if (Number.isFinite(expiry) && expiry > 0 && expiry * 1000 <= Date.now()) return null;
  return session;
}

export function saveLogin(dir, session) {
  return saveSession(dir, NAME, session);
}

export function forget(dir) {
  clearSession(dir, NAME);
}

/** Log in over HTTP and return `{ credentials, cookies, csrf }`. */
export async function login({ email, password }) {
  if (!email || !password) throw new Error("Pocket Concierge login needs an email and password");
  const session = { cookies: {}, csrf: null };

  const page = await fetch(HOME, {
    headers: { "user-agent": USER_AGENT, "accept-language": "ja,en;q=0.8" },
    signal: AbortSignal.timeout(20000),
  });
  absorbCookies(page, session.cookies);
  const html = await page.text();
  session.csrf = /<meta name="csrf-token" content="([^"]+)"/.exec(html)?.[1] || null;

  const data = await graphql(LOGIN, { email, password }, { session });
  const credentials = data?.userLogin?.credentials;
  if (!credentials?.accessToken) throw new Error("Pocket Concierge login did not return credentials");
  session.credentials = credentials;
  return session;
}

/** Sign up over HTTP. The account still needs the emailed confirmation link. */
export async function signup({ email, password, firstName, lastName, birthday }) {
  const mutation = `mutation signup($birthday: ISO8601Date!, $email: String!, $firstName: String!, $lastName: String!, $newsletter: Boolean!, $password: String!, $confirmationRedirectUrl: String) {
    userSignUp(input: { birthday: $birthday, email: $email, firstName: $firstName, lastName: $lastName, newsletter: $newsletter, password: $password, confirmationRedirectUrl: $confirmationRedirectUrl }) {
      clientMutationId
    }
  }`;
  const session = { cookies: {}, csrf: null };
  const page = await fetch(HOME, {
    headers: { "user-agent": USER_AGENT, "accept-language": "ja,en;q=0.8" },
    signal: AbortSignal.timeout(20000),
  });
  absorbCookies(page, session.cookies);
  const html = await page.text();
  session.csrf = /<meta name="csrf-token" content="([^"]+)"/.exec(html)?.[1] || null;
  await graphql(
    mutation,
    { email, password, firstName, lastName, birthday, newsletter: false, confirmationRedirectUrl: HOME },
    { session },
  );
  return { credentials: null, session };
}

/** Exchange the emailed confirmation token for a signed-in session. */
export async function confirmSignup(token, session = { cookies: {}, csrf: null }) {
  const mutation = `mutation confirm($token: String!) {
    userConfirmRegistrationWithToken(confirmationToken: $token) {
      authenticatable { id }
      credentials { accessToken client expiry tokenType uid }
    }
  }`;
  const data = await graphql(mutation, { token }, { session, csrf: false, authOrigin: false });
  const credentials = data?.userConfirmRegistrationWithToken?.credentials;
  if (!credentials?.accessToken) throw new Error("confirmation did not return credentials");
  return { ...session, credentials };
}

function matchSession(sessions, slot) {
  const epoch = slot.epoch;
  return (sessions || []).find((session) => {
    if (!session || session.__typename !== "ReservableAvailability") return false;
    if (slot.course && String(session.course?.id) !== String(slot.course)) return false;
    return Math.floor(new Date(session.startTime).getTime() / 1000) === epoch;
  });
}

function pickCard(cards) {
  return (cards || []).find((card) => card.defaultCard) || (cards || [])[0] || null;
}

/** Pure input builder; kept separate so the shape is testable without a login. */
export function buildReservationInput({ seat, shop, card, partySize }) {
  const course = seat.course || {};
  return {
    allergy: "",
    couponCode: "",
    courseId: String(course.id || ""),
    creditCardId: card ? String(card.id) : "",
    dateTime: new Date(seat.startTime).toISOString(),
    numberOfPeople: partySize,
    seatingType: seat.seatingType,
    secretSeatId: String(seat.id),
    serviceType: course.serviceType,
    venueId: String(shop.shop),
    visitFrequency: "FIRST_VISIT",
    visitPurpose: "OTHER",
  };
}

export async function prepare(shop, slot, { session, dir }) {
  if (!session?.credentials) throw Object.assign(new Error("Pocket Concierge session is missing"), { auth: true });
  if (slot.mode === "waitlist") {
    const err = new Error("waitlist seats are not booked automatically (only instant seats)");
    err.code = "WAITLIST";
    throw err;
  }

  const availability = (await graphql(SLOTS_QUERY, { id: shop.shop, date: slot.date }, { session, dir }))?.availabilitySearch;
  let seat = matchSession(availability, slot);

  if (!seat) {
    const secret = (await graphql(SECRET_QUERY, { id: shop.shop }, { session, dir }))?.secretAvailabilitySearch;
    seat = matchSession(secret, slot);
  }
  if (!seat) throw Object.assign(new Error("that seat is gone (it was not in availability or secret availability)"), { code: "SLOT_GONE" });

  const cards = (await graphql(CARDS_QUERY, { includeExpired: false }, { session, dir }))?.creditCardSearch;
  const card = pickCard(cards);

  const terms = (await graphql(TERMS_QUERY, { id: shop.shop }, { session, dir }))?.venue;
  const course = seat.course || {};

  return {
    summary: {
      date: slot.date,
      time: slot.time,
      party: shop.partySize,
      course: course.name || null,
      price: course.fixedPrice ?? course.costPerGuest ?? null,
      card: card ? `${card.cardBrand || "card"} ****${card.cardLast4}` : "none on file",
      cancelPolicy: terms?.reservationTerms || null,
    },
    input: buildReservationInput({ seat, shop, card, partySize: shop.partySize }),
  };
}

export async function confirm(shop, prepared, { session, dir }) {
  const data = await graphql(CREATE, { input: prepared.input }, { session, dir });
  const reservation = data?.reservationCreate?.reservation;
  if (!reservation?.id) throw new Error("Pocket Concierge did not return a reservation id");
  return { status: "booked", url: shop.url, reservation };
}

export function release() {
  // Pocket Concierge seats expire on their own (secretSeatExpiration).
}

export const booking = { prepare, confirm, release, loadSession, login, signup, confirmSignup, saveLogin, forget, needsSession: true };