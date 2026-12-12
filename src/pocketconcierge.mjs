// Pocket Concierge availability: anonymous GraphQL sessions for one venue and
// date. Catalogue reads live in pocketconcierge-catalogue.mjs and the signed-in
// booking flow in pocketconcierge-booking.mjs. No browser.
import { absorbCookies, cookieHeader, saveSession } from "./auth.mjs";
import { readJson, USER_AGENT } from "./http.mjs";
import { presentText, providerSchema, record } from "./operations-contract.mjs";
import { localParts } from "./time.mjs";

export { booking } from "./pocketconcierge-booking.mjs";
export { operations } from "./pocketconcierge-catalogue.mjs";

export const label = "Pocket Concierge";
export const hosts = /(^|\.)pocket-concierge\.jp$/i;
export const features = { meal: true, price: true };
export const currency = "JPY";
export const reservationsUrl = "https://www.pocket-concierge.jp/mypage/reservations";
export const signIn = "credentials";
export const envPrefix = "PC";

export const ENDPOINT = "https://www.pocket-concierge.jp/graphql";
export const RESTAURANT = /^https:\/\/www\.pocket-concierge\.jp\/(?:(?:ja|en)\/)?restaurants\/(\d+)\/?$/;
export const NAME = "pocketconcierge";
// Pocket Concierge publishes Japan time, and every venue is in Japan.
export const TIMEZONE = "Asia/Tokyo";

// Reservation windows, so a party size outside a slot's range is filtered here
// rather than advertised as bookable.
export const SLOTS_QUERY = `query Slots($id: ID!, $date: ISO8601Date!) {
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

export function parseShop(raw) {
  if (!raw.shop) throw new Error("shop is required (the Pocket Concierge restaurant URL or id)");
  const value = String(raw.shop).trim();
  const id = /^\d+$/.test(value) ? value : RESTAURANT.exec(value)?.[1];
  if (!id) throw new Error(`shop "${raw.shop}" is not a Pocket Concierge restaurant URL or id`);
  return {
    shop: id,
    url: `https://www.pocket-concierge.jp/restaurants/${id}`,
    ...(raw.course && { course: String(raw.course) }),
  };
}

export function shopUrl(shop) {
  return shop.url;
}

export function requestHeaders(session, { csrf = true, authOrigin = true } = {}) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "accept-language": "ja",
    origin: "https://www.pocket-concierge.jp",
    "user-agent": USER_AGENT,
  };
  if (authOrigin) headers["x-auth-origin"] = "GUEST_ORIGIN";
  const cookie = cookieHeader(session?.cookies);
  if (cookie) headers.cookie = cookie;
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

export async function graphql(query, variables, { session, dir, csrf = true, authOrigin = true } = {}) {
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
    throw Object.assign(new Error(`Pocket Concierge rejected the session (HTTP ${res.status})`), { auth: true, status: res.status });
  }
  const body = await readJson(res, "Pocket Concierge", 600_000);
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

export function numericId(value) {
  return typeof value === "string" && /^\d+$/.test(value) ? value : null;
}

const INVALID = Symbol();

// A nullable field: null when absent, the value when it has the given type.
function optional(value, type) {
  if (value == null) return null;
  return typeof value === type && (type !== "number" || Number.isFinite(value)) ? value : INVALID;
}

// The nullable fields of a course. Every one is checked, used or not: a present
// name or service type is a string, and a present price a finite number.
export function courseFields(value) {
  const fields = {
    name: optional(value.name, "string"),
    serviceType: optional(value.serviceType, "string"),
    fixedPrice: optional(value.fixedPrice, "number"),
    costPerGuest: optional(value.costPerGuest, "number"),
  };
  if (Object.values(fields).includes(INVALID)) return null;
  const price = fields.fixedPrice ?? fields.costPerGuest;
  return { name: presentText(fields.name), serviceType: presentText(fields.serviceType), price: price > 0 ? price : null };
}

const NO_COURSE = Object.freeze({ id: null, name: null, serviceType: null, price: null });

// A session's course: null fields when the seat is sold without one. A present
// course needs a numeric id.
function sessionCourse(value) {
  if (value == null) return NO_COURSE;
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
  if (session.seatingType != null && typeof session.seatingType !== "string") return null;
  const start = sessionStart(session.startTime);
  const course = sessionCourse(session.course);
  return start && course && { session, start, course };
}

export function projectSeats(seats, { partySize, course, url }) {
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
export function dateSeats(sessions, date) {
  const seats = sessions.map(sessionSeat);
  if (seats.some((seat) => !seat || seat.start.date !== date)) throw providerSchema();
  return seats;
}

/** Map sessions to slots; the course filter is optional, the party filter is not. */
export function availabilitySlots(sessions, { partySize, course, url, date }) {
  return projectSeats(dateSeats(sessions, date), { partySize, course, url });
}

/** Per-cycle state: one sessions request per venue and date, shared by every party size. */
export function createContext() {
  return new Map();
}

async function sessionsFor(shop, date) {
  const sessions = (await graphql(SLOTS_QUERY, { id: shop.shop, date }))?.availabilitySearch;
  if (!Array.isArray(sessions)) throw new Error("unexpected availability payload");
  return sessions;
}

export async function availability(shop, target, { context = createContext() } = {}) {
  const key = `${shop.shop}|${target.date}`;
  if (!context.has(key)) context.set(key, sessionsFor(shop, target.date));
  const sessions = await context.get(key);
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
