import fs from "node:fs";
import { fixture as readFixture, json, logRequest } from "./http.mjs";

// Swaps fetch for TableCheck's captured catalogue answers and synthetic
// timetable answers, so no test reaches the network. The catalogue fixtures
// are anonymous captures trimmed to two shops; timetable and malformed answers
// are synthetic. Any request outside the four anonymous reads answers 599.
const fixture = (name) => readFixture(`tablecheck-${name}.json`);
// The caller creates this file and reads every CLI process's requests from it.
const logFile = process.env.SEATGOBLIN_TEST_TABLECHECK_LOG;
if (logFile) fs.writeFileSync(logFile, "[]\n");

const response = (body, status = 200, type = "application/json") => json(body, status, { "content-type": type });
const page = (shops, meta) => ({ shops, meta });
const shops = (name) => fixture(name).shops;

// One timetable day in Tokyo: four bookable slots, a filled one, and a request-only one.
const slot = (time, extra) => [String(Date.parse(`2026-12-20T${time}:00+09:00`) / 1000), { available: true, seconds: Number(time.slice(0, 2)) * 3600 + Number(time.slice(3)) * 60, meal: time < "16:00" ? "lunch" : "dinner", ...extra }];
const timetableDay = Object.fromEntries([
  slot("11:00"),
  slot("17:00"),
  slot("18:30"),
  slot("20:00"),
  slot("19:00", { available: false }),
  slot("21:00", { available: false, rr_available: true }),
]);

const searches = {
  // A page that promises more without giving a cursor.
  nocursor: () => page(shops("search-page1"), { record_count: 1388, search_after: null, last_page: false }),
  last: () => page(shops("search-page1"), { record_count: 1388, search_after: shops("search-page1")[1].search_after, last_page: true }),
  oversized: () =>
    page(
      Array.from({ length: 101 }, (_, index) => ({ ...shops("search-page1")[0], _id: `oversized-${index}`, slug: `oversized-${index}` })),
      { record_count: 101, search_after: null, last_page: true },
    ),
  "malformed-null-shop": () => page([null], { record_count: 1, search_after: null, last_page: true }),
  "malformed-numeric-slug": () => page([{ slug: 302 }], { record_count: 1, search_after: null, last_page: true }),
  "malformed-name-object": () => page([{ ...shops("search-page1")[0], name_translations: [{ locale: "en", translation: { ja: "private venue name canary" } }] }], { record_count: 1, search_after: null, last_page: true }),
  "malformed-budget": () => page([{ ...shops("search-page1")[0], budget_dinner_avg: "private budget canary" }], { record_count: 1, search_after: null, last_page: true }),
  "malformed-cuisine-null": () => page([{ ...shops("search-page1")[0], cuisines: [null] }], { record_count: 1, search_after: null, last_page: true }),
  "malformed-no-meta": () => ({ shops: [] }),
  "malformed-count": () => page(shops("search-page1"), { record_count: "many", search_after: null, last_page: true }),
  "malformed-last-page": () => page(shops("search-page1"), { record_count: 2, search_after: null, last_page: "false" }),
};

const venue = shops("venue")[0];
const details = {
  "sushi-tokyo81": () => fixture("venue"),
  "artyzen-singapore-the-roof-garden": () => fixture("venue-excluded"),
  unknown: () => fixture("venue-empty"),
  "malformed-no-shops": () => ({}),
  "malformed-null-shop": () => page([null], {}),
  "malformed-other-venue": () => page([{ ...venue, slug: "another-venue" }], {}),
  "malformed-twice": () => page([venue, venue], {}),
  "malformed-station": () => page([{ ...venue, stations: [{ name_translations: "private station canary", distance: 1 }] }], {}),
  "malformed-universe": () => page([{ ...venue, shop_universe_ids: "private universe canary" }], {}),
  "legacy-new-york": () => metadata("legacy-new-york", "v1", "America/New_York"),
  "legacy-missing-timezone": () => metadata("legacy-missing-timezone", "v1", null),
  "legacy-invalid-timezone": () => metadata("legacy-invalid-timezone", "v1", "Mars/Olympus_Mons"),
  "http-error": () => response({ message: "private upstream detail" }, 500),
  "rate-limited": () => response({ message: "private rate-limit detail" }, 429),
  "blocked": () => response("<html>private blocked page</html>", 403, "text/html"),
  "non-json": () => response("private non-json venue", 200, "text/plain"),
  network: () => {
    throw new TypeError("private network detail");
  },
};

// Legacy answers. A party of 8 disables legacy booking for the synthetic v1 shop.
const timetables = {
  "legacy-shop": (party) => (party === "8" ? { status: "disabled" } : { data: { slots: { "2026-12-20": timetableDay, "2026-12-21": {} } } }),
  "legacy-new-york": () => ({ data: { slots: { "2026-12-20": {
    [String(Date.parse("2026-12-20T19:00:00-05:00") / 1000)]: { available: true, seconds: 68400, meal: "dinner" },
  } } } }),
  "legacy-missing-timezone": () => ({ data: { slots: { "2026-12-20": {} } } }),
  "legacy-invalid-timezone": () => ({ data: { slots: { "2026-12-20": {} } } }),
  "legacy-broken": () => ({ data: { slots: { "2026-12-20": { ...timetableDay, "1790000000": { available: true, meal: "dinner" } } } } }),
  "legacy-clock-mismatch": () => ({ data: { slots: { "2026-12-20": { [Object.keys(timetableDay)[0]]: { available: true, seconds: 39601 } } } } }),
  "legacy-date-mismatch": () => ({ data: { slots: { "2026-12-20": { [String(Date.parse("2026-12-21T11:00:00+09:00") / 1000)]: { available: true, seconds: 39600 } } } } }),
  "legacy-zero-epoch": () => ({ data: { slots: { "2026-12-20": { 0: { available: true, seconds: 0 } } } } }),
  "legacy-no-payload": () => { throw new TypeError("private network detail"); },
};

// v2 shop metadata: only the v2 shop is read through the hub. "both" and a
// metadata page without the shop are the two unsupported shapes.
const metadata = (slug, mode, timeZone = "Asia/Tokyo") => ({ shops: [{ _id: "000000000000000000000001", slug, booking_page_mode: mode, time_zone: timeZone }] });
const hubCalendar = (available) => {
  const body = fixture("v2-calendar");
  if (!available) {
    for (const slots of Object.values(body.availability_calendar.data)) {
      for (const stamp of Object.keys(slots)) slots[stamp] = { is_available: false };
    }
  }
  return body;
};

function answer(url, options) {
  const query = url.searchParams;
  if (url.pathname === "/v2/shop_search") {
    const cursor = query.get("search_after");
    if (cursor in searches) return searches[cursor]();
    const cuisines = query.getAll("cuisines[]");
    if (cuisines.includes("nothing")) return fixture("search-empty");
    if (cuisines.length) return fixture("search-cuisine");
    return fixture(cursor === fixture("search-page1").meta.search_after ? "search-page2" : "search-page1");
  }
  if (url.pathname === "/v2/hub/availability_calendar_v2") {
    return hubCalendar(JSON.parse(options.body).num_people !== 8);
  }
  const detail = /^\/v2\/shops\/([^/]+)$/.exec(url.pathname);
  // legacy-shop is a v1 shop whose legacy booking is off for a party of 8,
  // absent-shop is missing from its own metadata page, and both-shop has the
  // unsupported booking_page_mode "both".
  if (detail) {
    const mode = { "legacy-shop": "v1", "legacy-new-york": "v1", "legacy-missing-timezone": "v1", "legacy-invalid-timezone": "v1", "both-shop": "both" }[detail[1]] || "v2";
    return (details[detail[1]] || (() => metadata(detail[1] === "absent-shop" ? "another-shop" : detail[1], mode)))();
  }
  const timetable = /^\/[a-z]{2}\/shops\/([^/]+)\/available\/timetable$/.exec(url.pathname);
  if (timetable) return (timetables[timetable[1]] || (() => ({ status: "disabled" })))(query.get("reservation[num_people_adult]"));
  return response({ message: "forbidden request in read test" }, 599);
}

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  const headers = Object.keys(options.headers || {}).map((name) => name.toLowerCase());
  const method = options.method || "GET";
  logRequest(logFile, { method, host: url.hostname, path: url.pathname, query: [...url.searchParams], headers, body: options.body ?? null });
  const result = answer(url, options);
  return result instanceof Response ? result : response(result);
};
