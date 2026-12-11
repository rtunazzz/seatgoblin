import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(root, "test/fixtures", `pocketconcierge-${name}.json`), "utf8"));
const HASH = "8ea3591df5281066fe4f6cfc386479db9e249e74a6f8baae9fefaea6683195bf";
// The caller creates this file and reads every CLI process's requests from it.
const logFile = process.env.SEATGOBLIN_TEST_POCKETCONCIERGE_LOG;

// Venue reads are requested in Japanese, so the search, venue and session
// answers below are Japanese and use the course ids of that locale. The venue
// fixture rebuilds the raw shape of a captured Japanese detail. The captured
// English searches held 5-item pages and cannot answer a limit-50 request, so
// the search pages are synthetic and sized to match it: 204 sushi venues in
// 銀座・新橋・有楽町 (area 4), 50 + 50 + 50 + 50 + 4 over five pages, ids
// 245001 to 245204. The property list is the English capture, because filter
// names are resolved with an English request.

function rawResponse(body, status = 200, type = "application/json") {
  return new Response(body, { status, headers: { "content-type": type } });
}

const response = (body, status = 200) => rawResponse(body === null ? null : JSON.stringify(body), status);

const HANAKURUMA = fixture("venue").data.venue;
const OMakase = HANAKURUMA.courses[2];
const NIGIRI = HANAKURUMA.courses[0];

// One synthetic sushi venue of the 銀座・新橋・有楽町 area.
function sushiVenue(n) {
  return {
    id: String(245000 + n),
    name: `試験鮨 ${String(n).padStart(3, "0")}`,
    blurb: "検証用の合成データです。",
    address: { prefecture: { id: "13", name: "東京都" }, town: { name: "銀座" } },
    area: { id: "4", name: "銀座・新橋・有楽町" },
    cuisines: [{ id: "2", name: "寿司" }],
    priceRanges: [{ min: 8000, max: 12000, serviceType: "DINNER" }],
    realTimeBooking: true,
    isPublished: true,
    limitedScopeUrlHash: n.toString(16).padStart(64, "0"),
  };
}

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => sushiVenue(from + i));
const TOTALS = { totalCount: 204, totalPages: 5 };
const pageOf = (page, collection, totals = TOTALS) => ({
  data: { venuesSearch: { collection, metadata: { currentPage: page, limitValue: 50, ...totals } } },
});
// The last venue of page 1 is unpublished; page 5 holds the last four.
const sushi = [...range(1, 49), { ...sushiVenue(50), name: "非公開 試験鮨 050", isPublished: false }, ...range(51, 204)];
const sushiPage = (page) => response(pageOf(page, sushi.slice((page - 1) * 50, page * 50)));
const pastEnd = (page) => pageOf(page, []);
// One-venue page built from the venue fixture with one field broken.
const broken = (patch) => response(pageOf(1, [{ ...HANAKURUMA, ...patch }], { totalCount: 1, totalPages: 1 }));

// Each route takes the requested page and answers with a response.
const searches = {
  sushi: sushiPage,
  花車: () => response(pageOf(1, [HANAKURUMA], { totalCount: 1, totalPages: 1 })),
  nothing: () => response(pageOf(1, [], { totalCount: 0, totalPages: 0 })),
  // The collection follows the requested page while metadata.currentPage stays on 1.
  stuck: (page) => response(pageOf(1, sushi.slice((page - 1) * 50, page * 50))),
  // Page 4 comes back empty although the totals still promise five pages.
  inconsistent: (page) => response(pageOf(page, page === 4 ? [] : sushi.slice((page - 1) * 50, page * 50))),
  // More records than the 50 the request asked for.
  oversized: () => response(pageOf(1, sushi.slice(0, 51), { totalCount: 51, totalPages: 2 })),
  "malformed-null": () => response({ data: { venuesSearch: null }, private: "private-null-search-canary" }),
  "malformed-no-metadata": () => response({ data: { venuesSearch: { collection: [] } } }),
  "malformed-item": () => response(pageOf(1, [null], { totalCount: 1, totalPages: 1 })),
  "malformed-numeric-id": () => broken({ id: 245375 }),
  "malformed-name-object": () => broken({ name: { ja: "private venue name canary" } }),
  "malformed-locality-object": () => broken({ address: { prefecture: { id: "23", name: "愛知県" }, town: { name: { ja: "private town canary" } } } }),
  "malformed-cuisine-null": () => broken({ cuisines: [null] }),
  "malformed-cuisine-nameless": () => broken({ cuisines: [{ id: "2" }] }),
  "malformed-area-idless": () => broken({ area: { name: "中部・東海・軽井沢エリア" } }),
  "malformed-prefecture-string": () => broken({ address: { prefecture: "愛知県", town: { name: "名駅" } } }),
  "malformed-price-range-null": () => broken({ priceRanges: [null] }),
  "malformed-no-data": () => response({}),
  "malformed-errors": () =>
    response({ errors: [{ message: "private upstream detail", extensions: { code: "INTERNAL_SERVER_ERROR" } }], data: null }),
  "malformed-html": () => rawResponse("<html>private blocked page</html>", 200, "text/html"),
  blocked: () => rawResponse("<html>private blocked page</html>", 403, "text/html"),
  "rate-limited": () => response({ message: "private rate-limit detail" }, 429),
  upstream: () => response({ message: "private upstream detail" }, 500),
  network: () => {
    throw new Error("private network detail");
  },
};

// Filter names resolve against the English property list.
const properties = {
  default: () => response(fixture("properties")),
  "area-null": () => response({ data: { areas: [null], cuisines: [] } }),
  "area-nameless": () => response({ data: { areas: [{ id: "4" }], cuisines: [] } }),
  "cuisine-null": () => response({ data: { areas: [], cuisines: [null] } }),
  "cuisines-object": () => response({ data: { areas: [], cuisines: {} } }),
};
const PROPERTY_ROUTES = new Map([
  ["broken-area-null", "area-null"],
  ["broken-area-nameless", "area-nameless"],
  ["broken-cuisine-null", "cuisine-null"],
  ["broken-cuisines-object", "cuisines-object"],
]);

// Venue ids must be numeric or a limited-scope hash, so the variants are keyed numerically.
const details = {
  245375: () => response(fixture("venue")),
  [HASH]: () => response(fixture("venue")),
  245376: () => response({ data: { venue: { ...HANAKURUMA, id: "245376", name: "非公開 試験鮨", isPublished: false } } }),
  245377: () => {
    const body = fixture("venue");
    body.data.venue.courses = null;
    return response(body);
  },
  999999999: () => response(fixture("not-found")),
  100001: () => response({ data: { venue: null }, private: "private-null-venue-canary" }),
  100002: () => {
    const body = fixture("venue");
    delete body.data.venue.courses;
    return response(body);
  },
  100003: () => {
    const body = fixture("venue");
    body.data.venue.courses = "private courses canary";
    return response(body);
  },
  100004: () => {
    const body = fixture("venue");
    body.data.venue.courses = [{ id: "165751", name: "握りコース" }, { name: "private course canary" }];
    return response(body);
  },
  100005: () => rawResponse("private non-json venue", 200, "text/plain"),
  100006: () => rawResponse("<html>private blocked page</html>", 403, "text/html"),
  100007: () => response({ data: { venue: { ...HANAKURUMA, courses: [null] } } }),
  100008: () => response({ data: { venue: { ...HANAKURUMA, nearestStations: [null] } } }),
  100009: () => response({ data: { venue: { ...HANAKURUMA, cuisines: [{ id: 2, name: "寿司" }] } } }),
  100010: () => response({ data: { venue: { ...HANAKURUMA, address: { prefecture: null, town: "名駅" } } } }),
  100011: () =>
    response({
      data: { venue: { ...HANAKURUMA, courses: [{ id: "165751", name: "握りコース", fixedPrice: 1000, costPerGuest: "private course price canary" }] } },
    }),
  100012: () => response({ data: { venue: { ...HANAKURUMA, courses: [{ id: "165751", name: { ja: "private course name canary" } }] } } }),
  100013: () => response({ data: { venue: { ...HANAKURUMA, courses: [{ id: "165751", name: "握りコース", serviceType: { code: "DINNER" } }] } } }),
  100014: () => response({ data: { venue: { ...HANAKURUMA, courses: [{ id: "165751", name: "握りコース", fixedPrice: "22000" }] } } }),
  // A course whose optional fields are all null.
  100015: () =>
    response({ data: { venue: { ...HANAKURUMA, courses: [{ id: "165751", name: null, serviceType: null, fixedPrice: null, costPerGuest: null }] } } }),
  // A projected text field that is present with another type.
  100016: () => response({ data: { venue: { ...HANAKURUMA, name: { ja: "private venue name canary" } } } }),
  100017: () =>
    response({ data: { venue: { ...HANAKURUMA, address: { prefecture: { id: "23", name: "愛知県" }, town: { name: { ja: "private town canary" } } } } } }),
  100018: () => response({ data: { venue: { ...HANAKURUMA, blurb: ["private blurb canary"] } } }),
  100019: () => response({ data: { venue: { ...HANAKURUMA, localizedAddress: { ja: "private address canary" } } } }),
  100020: () => response({ data: { venue: { ...HANAKURUMA, phoneNumber: 524335855 } } }),
  100021: () => response({ data: { venue: { ...HANAKURUMA, businessHours: null, holidays: { ja: "private holidays canary" } } } }),
  100022: () => response({ data: { venue: { ...HANAKURUMA, websiteUrl: { url: "https://example.test/private" } } } }),
};

// A session for a request on 2026-12-20; the course objects carry a canary field that must not reach the output.
const SESSION_DAY = "2026-12-20";
const without = (session, key) => {
  delete session[key];
  return session;
};
const session = (id, startTime, endTime, minPartySize, maxPartySize, course, extra = {}) => ({
  __typename: "ReservableAvailability",
  id,
  startTime,
  endTime,
  seatingType: "COUNTER",
  minPartySize,
  maxPartySize,
  secretSeatExpiration: "private-seat-expiration-canary",
  course,
  ...extra,
});
const sessions = [
  session(9, `${SESSION_DAY}T11:30:00+09:00`, `${SESSION_DAY}T14:00:00+09:00`, 2, 6, NIGIRI, {
    __typename: "WaitlistableAvailability",
  }),
  session(10, `${SESSION_DAY}T17:00:00+09:00`, `${SESSION_DAY}T19:00:00+09:00`, 1, 4, OMakase),
  session(11, `${SESSION_DAY}T18:00:00+09:00`, `${SESSION_DAY}T20:00:00+09:00`, 5, 8, OMakase, { seatingType: "TABLE" }),
];

const availability = {
  "2026-12-21": [],
  // Partial sessions: a missing party bound or an unknown type.
  "2027-01-10": [without(session(9, "2027-01-10T17:00:00+09:00", "", 1, 4, OMakase), "minPartySize")],
  "2027-01-11": [without(session(9, "2027-01-11T17:00:00+09:00", "", 1, 4, OMakase), "maxPartySize")],
  "2027-01-12": [without(session(9, "2027-01-12T17:00:00+09:00", "", 1, 4, OMakase), "__typename")],
  "2027-01-13": [session(9, "2027-01-13T17:00:00+09:00", "", 1, 4, OMakase, { __typename: "OtherAvailability" })],
  // A partial session at 09:00 beside a valid one at 18:00.
  "2027-01-14": [
    without(session(9, "2027-01-14T09:00:00+09:00", "", 1, 4, OMakase), "minPartySize"),
    session(10, "2027-01-14T18:00:00+09:00", "2027-01-14T20:00:00+09:00", 1, 4, OMakase),
  ],
  // A valid fixed price beside a cost per guest that is not a number.
  "2027-01-16": [session(9, "2027-01-16T17:00:00+09:00", "", 1, 4, { id: "165797", name: "おまかせコース", fixedPrice: 1000, costPerGuest: "private course price canary" })],
  // Offsets outside the ISO 8601 range.
  "2027-01-17": [session(9, "2027-01-17T17:00:00+09:60", "", 1, 4, OMakase)],
  "2027-01-19": [session(9, "2027-01-19T17:00:00+24:00", "", 1, 4, OMakase)],
  // Fractions of one second, read by their first three digits. The long ones
  // would round into the next second, at 23:59:59 into the next day.
  "2027-01-18": [
    session(9, "2027-01-18T12:30:00.9999+09:00", "", 1, 4, NIGIRI),
    session(10, "2027-01-18T12:30:00.9999999999999999+09:00", "", 1, 4, OMakase),
    session(11, "2027-01-18T23:59:59.9999+09:00", "", 1, 4, NIGIRI),
    session(12, "2027-01-18T23:59:59.9999999999999999+09:00", "", 1, 4, OMakase),
  ],
  // The widest offsets ISO 8601 allows.
  "2027-01-20": [
    session(9, "2027-01-20T08:00:00+14:00", "", 1, 4, OMakase),
    session(10, "2027-01-19T15:00:00-00:00", "", 1, 4, OMakase),
  ],
  // seatingType: a string on a reservable seat, and null or absent.
  "2027-01-26": [
    session(9, "2027-01-26T17:00:00+09:00", "", 1, 4, OMakase, { seatingType: null }),
    without(session(10, "2027-01-26T18:00:00+09:00", "", 1, 4, OMakase, { __typename: "WaitlistableAvailability" }), "seatingType"),
  ],
  // seatingType of another type, in the last case in a session the party filter would drop.
  "2027-01-21": [session(9, "2027-01-21T17:00:00+09:00", "", 1, 4, OMakase, { seatingType: { ja: "private seating canary" } })],
  "2027-01-22": [session(9, "2027-01-22T17:00:00+09:00", "", 1, 4, OMakase, { seatingType: ["COUNTER"] })],
  "2027-01-23": [session(9, "2027-01-23T17:00:00+09:00", "", 1, 4, OMakase, { seatingType: 2 })],
  "2027-01-24": [session(9, "2027-01-24T17:00:00+09:00", "", 1, 4, OMakase, { seatingType: true })],
  "2027-01-25": [session(9, "2027-01-25T17:00:00+09:00", "", 5, 8, OMakase, { seatingType: { ja: "private seating canary" } })],
  "2026-12-22": [{}],
  "2026-12-23": [session(9, "not a time", "", 1, 4, OMakase)],
  "2026-12-24": "private non-array availability",
  "2026-12-25": [session(9, "2026-12-25T17:00:00+09:00", "2026-12-25T19:00:00+09:00", 1, 4, { id: "165797", name: "おまかせコース", serviceType: "DINNER" })],
  "2026-12-26": [session(9, "2026-12-26", "", 1, 4, OMakase)],
  "2026-12-27": [session(9, "2026-12-27T17:00:00", "", 1, 4, OMakase)],
  // 2026-12-28T01:00 and 12:30:45 in Tokyo, written with another offset and with seconds.
  "2026-12-28": [
    session(9, "2026-12-27T16:00:00Z", "2026-12-27T18:00:00Z", 1, 4, OMakase),
    session(10, "2026-12-28T12:30:45.500+09:00", "2026-12-28T14:30:45+09:00", 1, 4, NIGIRI),
  ],
  // 23:30 on the 29th in Tokyo, answered for a request on the 30th.
  "2026-12-30": [session(9, "2026-12-29T23:30:00+09:00", "2026-12-30T01:30:00+09:00", 1, 4, OMakase)],
  // The evening before beside a valid session, in a session outside party size 2.
  "2026-12-31": [
    session(10, "2026-12-31T18:00:00+09:00", "2026-12-31T20:00:00+09:00", 1, 4, OMakase),
    session(9, "2026-12-30T23:30:00+09:00", "2026-12-31T01:30:00+09:00", 5, 8, NIGIRI),
  ],
  // Written on the requested date, and another local date in Tokyo: 00:30 at
  // +14:00 is 19:30 on the 17th, and 20:00 at -12:00 is 17:00 on the 20th.
  "2026-12-18": [session(9, "2026-12-18T00:30:00+14:00", "2026-12-18T02:30:00+14:00", 1, 4, OMakase)],
  "2026-12-19": [session(9, "2026-12-19T20:00:00-12:00", "2026-12-19T22:00:00-12:00", 1, 4, OMakase)],
  // Written on the 27th, and on the 28th in Tokyo.
  "2026-12-27": [
    session(9, "2026-12-27T16:00:00Z", "2026-12-27T18:00:00Z", 1, 4, OMakase),
    session(10, "2026-12-27T20:00:00-12:00", "2026-12-27T22:00:00-12:00", 1, 4, NIGIRI),
  ],
  // Each impossible time below normalizes to the date that is asked for.
  "2026-03-02": [session(9, "2026-02-30T17:00:00+09:00", "2026-03-02T19:00:00+09:00", 1, 4, OMakase)],
  "2027-03-01": [session(9, "2027-02-29T17:00:00+09:00", "2027-03-01T19:00:00+09:00", 1, 4, OMakase)],
  "2027-01-01": [session(9, "2026-13-01T00:00:00+09:00", "2027-01-01T02:00:00+09:00", 1, 4, OMakase)],
  "2027-01-06": [session(9, "2027-01-05T24:00:00+09:00", "2027-01-06T02:00:00+09:00", 1, 4, OMakase)],
  "2026-04-06": [session(9, "2026-04-05T24:00:00+09:00", "2026-04-06T02:00:00+09:00", 1, 4, OMakase)],
  "2026-06-10": [session(9, "2026-06-10T12:60:00+09:00", "2026-06-10T14:00:00+09:00", 1, 4, OMakase)],
  "2026-07-11": [session(9, "2026-07-11T12:00:60+09:00", "2026-07-11T14:00:00+09:00", 1, 4, OMakase)],
  "2026-07-31": [session(9, "2026-08-00T12:00:00+09:00", "2026-08-00T14:00:00+09:00", 1, 4, OMakase)],
  // A real leap day, and 02:00 at +05:30, which is 05:30 on the 29th in Tokyo.
  "2028-02-29": [session(9, "2028-02-29T17:00:00+09:00", "2028-02-29T19:00:00+09:00", 1, 4, OMakase)],
  "2026-12-29": [session(9, "2026-12-29T02:00:00+05:30", "2026-12-29T04:00:00+05:30", 1, 4, OMakase)],
  // Malformed courses. The last sits in a session the party filter would drop.
  "2026-11-01": [session(9, "2026-11-01T17:00:00+09:00", "", 1, 4, { id: { nested: "private course id canary" }, name: "おまかせコース" })],
  "2027-01-03": [session(9, "2027-01-03T17:00:00+09:00", "2027-01-03T19:00:00+09:00", 1, 4, { id: { nested: "private course id canary" }, name: "おまかせコース" })],
  "2026-11-02": [session(9, "2026-11-02T17:00:00+09:00", "", 1, 4, { name: "おまかせコース" })],
  "2026-11-03": [session(9, "2026-11-03T17:00:00+09:00", "", 1, 4, { id: 165797, name: "おまかせコース" })],
  "2026-11-04": [session(9, "2026-11-04T17:00:00+09:00", "", 1, 4, { id: "165797", name: { ja: "private course name canary" } })],
  "2026-11-05": [session(9, "2026-11-05T17:00:00+09:00", "", 1, 4, { id: "165797", name: "おまかせコース", fixedPrice: "34100" })],
  "2026-11-06": [session(9, "2026-11-06T17:00:00+09:00", "", 1, 4, { id: "165797", name: "おまかせコース", fixedPrice: true, costPerGuest: 34100 })],
  "2026-11-07": [session(9, "2026-11-07T17:00:00+09:00", "", 1, 4, { id: "165797", name: "おまかせコース", fixedPrice: null, costPerGuest: "34100" })],
  "2026-11-08": [session(9, "2026-11-08T17:00:00+09:00", "", 1, 4, { id: "165797", name: "おまかせコース", serviceType: 2 })],
  "2026-11-09": [session(9, "2026-11-09T17:00:00+09:00", "", 1, 4, "private course canary")],
  "2026-11-10": [session(9, "2026-11-10T17:00:00+09:00", "", 1, 4, [])],
  "2026-11-11": [session(9, "2026-11-11T17:00:00+09:00", "", 5, 8, { id: "165797", name: "おまかせコース", fixedPrice: "34100" })],
  // A seat sold without a course, and a present course whose fields are null.
  "2026-11-20": [
    session(9, "2026-11-20T17:00:00+09:00", "2026-11-20T19:00:00+09:00", 1, 4, null),
    session(10, "2026-11-20T18:00:00+09:00", "2026-11-20T20:00:00+09:00", 1, 4, undefined),
  ],
  "2026-11-21": [
    session(9, "2026-11-21T17:00:00+09:00", "2026-11-21T19:00:00+09:00", 1, 4, {
      id: "165797",
      name: null,
      serviceType: null,
      fixedPrice: null,
      costPerGuest: 5000,
    }),
  ],
};

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  const method = options.method || "GET";
  const body = options.body ? JSON.parse(options.body) : {};
  if (logFile) {
    const calls = JSON.parse(fs.readFileSync(logFile, "utf8"));
    calls.push({
      method,
      path: url.pathname,
      operation: /^query (\w+)/.exec(body.query)?.[1],
      mutation: /^\s*mutation\b/.test(body.query),
      headerNames: Object.keys(options.headers).sort(),
      authOrigin: options.headers["x-auth-origin"],
      language: options.headers["accept-language"],
      variables: body.variables,
    });
    fs.writeFileSync(logFile, `${JSON.stringify(calls, null, 2)}\n`);
  }

  if (url.pathname !== "/graphql" || method !== "POST") return response({ message: "unknown test endpoint" }, 404);
  if (/^\s*mutation\b/.test(body.query)) return response({ message: "booking endpoint forbidden in read test" }, 599);

  // The property query carries no variables, so a broken list is selected by the
  // filter name the process was started with.
  if (/^query SearchProperties/.test(body.query)) {
    const selected = process.argv.map((arg) => PROPERTY_ROUTES.get(arg)).find(Boolean);
    return properties[selected || "default"]();
  }
  if (/^query searchVenues/.test(body.query)) {
    const keyword = body.variables.keyword;
    const page = body.variables.pagination.page;
    // Area 4 with no keyword answers its first 27 sushi venues.
    if (keyword === undefined && body.variables.areaIds?.includes("4")) {
      return response(pageOf(1, sushi.slice(0, 27), { totalCount: 27, totalPages: 1 }));
    }
    const route = searches[keyword];
    if (!route) return response({ message: "unknown test query" }, 404);
    return route(page) ?? pastEnd(page);
  }
  if (/^query Slots\b/.test(body.query)) {
    const value = availability[body.variables.date];
    return response({ data: { availabilitySearch: value === undefined ? sessions : value } });
  }
  if (/^query PartialVenueWithCourses/.test(body.query)) {
    const route = details[body.variables.id];
    if (!route) return response({ message: "unknown test venue" }, 404);
    return route();
  }
  return response({ message: "forbidden query in read test" }, 599);
};
